//! Build the projected register and commit exactly the decisions that produced
//! that projection. Manual edits in this module belong to a run until apply.
use super::*;

pub(super) fn discard(db: &Connection, proj: &Project, wf: &Workflow, run: &str) -> Result<()> {
    close(db, proj, run)?;
    wf.record(db, proj, json!({"run":run,"status":"discarded"}))?;
    touch(db, &proj.id)
}
fn close(db: &Connection, proj: &Project, run: &str) -> Result<()> {
    ensure!(
        db.execute(
            "DELETE FROM project_plans WHERE id=? AND project=? AND kind='workflow'",
            params![run, proj.id]
        )? == 1,
        "This review was already handled"
    );
    Ok(())
}

pub(super) fn update(db: &Connection, proj: &Project, plan: &mut Value) -> Result<()> {
    let run = required(plan, "plan")?.to_owned();
    let version = plan["version"].as_i64().context("Invalid run version")?;
    plan["version"] = json!(version + 1);
    ensure!(db.execute("UPDATE project_plans SET data=? WHERE id=? AND project=? AND kind='workflow' AND json_extract(data,'$.version')=?",
        params![plan.to_string(),run,proj.id,version])?==1,"Review changed. Reopen it.");
    touch(db, &proj.id)
}

fn edit(proj: &Project, wf: &Workflow, plan: &mut Value, changes: &[Value]) -> Result<()> {
    let mut seen = HashSet::new();
    ensure!(!changes.is_empty(), "Choose records to review");
    for change in changes {
        let id = required(change, "file")?;
        ensure!(
            seen.insert(id) && array(plan, "files")?.iter().any(|f| f["id"] == id),
            "Choose distinct files in this run"
        );
        if let Some(skip) = change.get("skip") {
            ensure!(skip.is_boolean(), "Choose whether to skip this document");
            plan["decisions"][id]["skip"] = skip.clone();
        }
        if let Some(values) = change.get("values") {
            for (field, v) in values
                .as_object()
                .context("Choose corrections by field ID")?
            {
                ensure!(
                    wf.definition.fields.contains(field),
                    "Field is outside this workflow"
                );
                let value = if v.is_null() {
                    Value::Null
                } else {
                    records::typed(records::get_field(proj, field)?, v)?
                };
                plan["decisions"][id]["values"][field] = value;
            }
        }
    }
    plan["edited"] = json!(true);
    Ok(())
}

struct MatchTable {
    revision: String,
    rows: HashMap<String, Value>,
}

fn match_tables(
    db: &Connection,
    proj: &Project,
    wf: &Workflow,
) -> Result<HashMap<String, MatchTable>> {
    let mut tables = HashMap::new();
    for key in &wf.definition.fields {
        let f = records::get_field(proj, key)?;
        if f["type"] == "link" {
            let (revision, rows) = records::matches_for(db, proj, &f["lookup"])?;
            tables.insert(key.clone(), MatchTable { revision, rows });
        }
    }
    Ok(tables)
}

fn project_cell(
    row: &mut Value,
    field: &Value,
    plan: &Value,
    table: Option<&MatchTable>,
    required_value: bool,
) -> Result<Value> {
    let key = required(field, "id")?;
    let id = required(row, "id")?;
    let old = &row["cells"][key];
    let manual = !old["manual"].is_null();
    let edit = &plan["decisions"][id]["values"][key];
    let mut candidate = plan["values"][id][key].clone();
    if let Some(table) = table
        && !manual
    {
        let config = &field["lookup"];
        let value = records::text(records::column(row, required(config, "field")?));
        candidate = records::link_candidate(
            &table.rows,
            &value,
            required(config, "file")?,
            &table.revision,
            required(row, "revision")?,
        );
    }
    let before = if manual || !old["value"].is_null() {
        &old["value"]
    } else {
        &old["accepted"]["value"]
    };
    let mut issue = None;
    let mut write = Value::Null;
    let mut value = old["value"].clone();
    let mut source = if manual { "manual" } else { "current" };
    if table.is_none() && !old["proposed"].is_null() {
        issue = Some("Another suggestion is pending. Review it in the register or skip this row.");
    } else if !edit.is_null() {
        value = edit.clone();
        source = "correction";
        write = json!({"value":edit,"revision":row["revision"],"method":"manual"});
    } else if !manual && !candidate.is_null() {
        if candidate["state"] == "verified" {
            value = candidate["value"].clone();
            source = if table.is_some() {
                "match"
            } else {
                "suggestion"
            };
            candidate["run"] = plan["plan"].clone();
            write = candidate.clone();
        } else if required_value || candidate["state"] != "missing" || table.is_some() {
            issue = Some(
                candidate["reason"]
                    .as_str()
                    .unwrap_or("No verified value. Enter a correction or skip this row."),
            );
        }
    }
    if issue.is_none() && required_value && value.is_null() {
        issue = Some("Required value is missing");
    }
    let cell = json!({"field":key,"before":before,"value":value,"source":source,"candidate":candidate,
        "issue":issue,"write":write,"previous":if manual{&old["manual"]}else{&old["accepted"]}});
    if !write.is_null() {
        let target = &mut row["cells"][key];
        target["value"] = value;
        target["state"] = json!(if source == "correction" {
            "manual"
        } else {
            "accepted"
        });
        target["proposed"] = Value::Null;
    }
    Ok(cell)
}

struct Review {
    rows: Vec<Value>,
    unresolved: usize,
    skipped: usize,
    projected: Value,
}

// Applying a changed key refreshes all dependent matches. A column outside
// this review keeps its new match pending, so a view filtered by that column
// must no longer count the old match. Manual overrides remain effective.
fn project_pending_links(
    proj: &Project,
    before: &Value,
    after: &mut Value,
    cells: &[Value],
) -> Result<()> {
    for field in proj.fields().iter().filter(|f| f["type"] == "link") {
        let key = required(&field["lookup"], "field")?;
        let column = required(field, "id")?;
        if records::column(before, key) == records::column(after, key)
            || cells
                .iter()
                .any(|c| c["field"] == column && !c["write"].is_null())
        {
            continue;
        }
        let cell = &mut after["cells"][column];
        cell["proposed"] = json!({});
        if cell["manual"].is_null() {
            cell["value"] = Value::Null;
            cell["state"] = json!("stale");
        }
    }
    Ok(())
}

fn project_review(
    db: &Connection,
    proj: &Project,
    wf: &Workflow,
    plan: &Value,
    snap: &mut Snapshot,
) -> Result<Review> {
    let tables = match_tables(db, proj, wf)?;
    let files = snap
        .files
        .iter()
        .map(|f| Ok((required(f, "id")?, f)))
        .collect::<Result<HashMap<_, _>>>()?;
    let mut rows = vec![];
    let mut unresolved = 0;
    let mut skipped = 0;
    let def = &wf.definition;
    let mut keys = def.fields.clone();
    // Lookup keys may themselves be proposed or corrected by this review.
    keys.sort_by_key(|k| tables.contains_key(k));
    for row in &mut snap.rows {
        let id = required(row, "id")?;
        let Some(file) = files.get(id) else { continue };
        let skip = plan["decisions"][id]["skip"] == true;
        let mut projected = row.clone();
        let mut cells = vec![];
        for key in &keys {
            let field = records::get_field(proj, key)?;
            let required_value = def.required.as_ref().is_some_and(|ids| ids.contains(key));
            cells.push(project_cell(
                &mut projected,
                field,
                plan,
                tables.get(key),
                required_value,
            )?);
        }
        project_pending_links(proj, row, &mut projected, &cells)?;
        for c in &mut cells {
            let field = records::get_field(proj, required(c, "field")?)?;
            if !c["value"].is_null()
                && calculation::currency(field, &projected).as_deref() == Some("Unknown")
            {
                let code = required(field, "currencyField")?;
                c["issue"] = if def.fields.iter().any(|k| k == code) {
                    json!("Enter the three-letter currency code")
                } else {
                    let label = required(records::get_field(proj, code)?, "label")?;
                    json!(format!(
                        "Missing currency. Include {label} in the workflow or skip this document."
                    ))
                };
            }
        }
        let has_issue = cells.iter().any(|c| !c["issue"].is_null());
        rows.push(json!({"file":id,"name":file["name"],"change":file["change"],"revision":file["revision"],"skip":skip,"unresolved":has_issue,"cells":cells}));
        if skip {
            skipped += 1;
        } else if has_issue {
            unresolved += 1;
        } else {
            projected["reviewed"] = projected["revision"].clone();
            projected["status"] = json!(records::row_status(&projected));
            *row = projected;
        }
    }
    let projected = inputs::totals(proj, def, &snap.rows)?;
    Ok(Review {
        rows,
        unresolved,
        skipped,
        projected,
    })
}

fn write_cell(db: &Connection, proj: &Project, file: &str, cell: &Value, run: &str) -> Result<()> {
    let key = required(cell, "field")?;
    let mut write = cell["write"].clone();
    let manual = cell["source"] == "correction";
    if manual {
        write["updated"] = json!(now());
        db.execute(
            "INSERT INTO project_cells(file,field,manual) VALUES(?,?,?)
          ON CONFLICT(file,field) DO UPDATE SET manual=excluded.manual,proposed=NULL",
            params![file, key, write.to_string()],
        )?;
    } else {
        ensure!(write["state"] == "verified", "Unverified suggestion");
        index::check_link(db, proj, &write)?;
        db.execute(
            "INSERT INTO project_cells(file,field,accepted) VALUES(?,?,?)
          ON CONFLICT(file,field) DO UPDATE SET accepted=excluded.accepted,proposed=NULL",
            params![file, key, write.to_string()],
        )?;
    }
    history(
        db,
        &proj.id,
        Some(file),
        Some(key),
        if manual { "corrected" } else { "accepted" },
        &json!({"before":cell["previous"],"candidate":write,"after":write["value"],"run":run,"revision":write["revision"]}),
    )
}

fn apply(
    db: &Connection,
    proj: &Project,
    wf: &Workflow,
    plan: &Value,
    review: Review,
) -> Result<Value> {
    ensure!(
        review.unresolved == 0,
        "Resolve or explicitly skip every exception before applying"
    );
    let run = required(plan, "plan")?;
    close(db, proj, run)?;
    let mut changed = HashSet::new();
    for linked in [false, true] {
        // Refresh dependent links *before* accepting the matches shown in
        // the projection, so a proposed key cannot create a second review.
        if linked && !changed.is_empty() {
            records::refresh_links(db, proj, Some(&changed), None)?;
        }
        for row in &review.rows {
            let file = required(row, "file")?;
            let skipped = row["skip"] == true;
            if !skipped {
                for cell in array(row, "cells")?
                    .iter()
                    .filter(|c| !c["write"].is_null())
                {
                    let field = records::get_field(proj, required(cell, "field")?)?;
                    if (field["type"] == "link") == linked {
                        write_cell(db, proj, file, cell, run)?;
                    }
                }
                if !linked {
                    changed.insert(file);
                    db.execute(
                        "UPDATE project_files SET reviewed=revision WHERE id=? AND project=?",
                        params![file, proj.id],
                    )?;
                }
            }
            if linked {
                inputs::remember(db, wf, file, required(row, "revision")?, skipped)?;
            }
        }
    }
    db.execute(
        "UPDATE project_workflows SET totals=?,updated=? WHERE id=? AND project=?",
        params![review.projected.to_string(), now(), wf.id, proj.id],
    )?;
    let result = json!({"run":run,"status":"applied","applied":changed.len(),"skipped":review.skipped,
        "view":wf.definition.view,"totals":review.projected,"client":plan["client"]});
    wf.record(db, proj, result.clone())?;
    touch(db, &proj.id)?;
    Ok(result)
}

pub(super) fn decide(
    db: &Connection,
    proj: &Project,
    p: &Value,
    rows: Vec<Value>,
) -> Result<Value> {
    let run = required(p, "run")?;
    let mut plan = page::plan(db, proj, run)?;
    ensure!(plan["kind"] == "workflow", "Choose a pending workflow");
    let wf = Workflow::get(db, proj, required(&plan, "workflow")?)?;
    let apply_now = p["action"] == "workflow_apply";
    let discard_now = !apply_now && p["discard"] == true;
    let editing = !p["changes"].is_null();
    if editing || apply_now || discard_now {
        ensure!(
            p["version"] == plan["version"],
            "Run changed. Review the latest version."
        );
    }
    if discard_now {
        discard(db, proj, &wf, run)?;
        return Ok(json!({"run":run,"status":"discarded"}));
    }
    ensure!(
        wf.version == plan["workflowVersion"],
        "Workflow changed. Start a new run."
    );
    if plan["share"].is_string() {
        ensure!(wf.definition.shared, "Workflow is no longer shared");
        crate::sharing::check_request(db, &plan)?;
    }
    let mut snap = Snapshot::build(db, proj, &wf, rows, plan["retrySkipped"] == true)?;
    snap.validate(db, proj, &wf, &plan)?;
    if editing {
        ensure!(!apply_now, "Review corrections before applying");
        edit(proj, &wf, &mut plan, array(p, "changes")?)?;
        update(db, proj, &mut plan)?;
    }
    let mut review = project_review(db, proj, &wf, &plan, &mut snap)?;
    if apply_now {
        ensure!(
            p["confirm"] == true,
            "Confirm applying the reviewed workflow"
        );
        let result = apply(db, proj, &wf, &plan, review)?;
        // Matching and writing a large batch can take time. Roll back every
        // decision if a document or sheet changed on disk during that work.
        snap.validate(db, proj, &wf, &plan)?;
        return Ok(result);
    }
    let offset = p["offset"].as_u64().unwrap_or(0) as usize;
    let limit = p["limit"].as_u64().unwrap_or(50).clamp(1, 100) as usize;
    let total = review.rows.len();
    let first_issue = review
        .rows
        .iter()
        .position(|row| row["unresolved"] == true && row["skip"] != true);
    let mut shown = vec![];
    let mut bytes = 0;
    // Manual reviews may have no suggested quotes. Give each visible document
    // a revision-bound entry point to the usual source preview.
    let mut first = db.prepare(
        "SELECT json_object('file',file,'revision',?2,'part',part,'location',location,
                'sheet',sheet,'method',method,'quote','')
         FROM passages WHERE file=?1 ORDER BY sheet,part LIMIT 1",
    )?;
    for row in review.rows.iter_mut().skip(offset).take(limit) {
        let source: Option<String> = first
            .query_row(
                params![required(row, "file")?, required(row, "revision")?],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(source) = source {
            row["source"] = decode(&source)?;
        }
        for cell in row["cells"].as_array_mut().unwrap() {
            let data = cell.as_object_mut().unwrap();
            data.remove("write");
            data.remove("previous");
        }
        bytes += serde_json::to_vec(&row)?.len();
        if bytes > 8 * 1024 * 1024 && !shown.is_empty() {
            break;
        }
        shown.push(row);
    }
    Ok(
        json!({"workflow":wf.id,"name":wf.definition.name,"run":run,"version":plan["version"],
        "view":wf.definition.view,"client":plan["client"],"rows":shown,"total":total,"offset":offset,
        "unresolved":review.unresolved,"firstIssue":first_issue,"skipped":review.skipped,"previous":wf.totals,
        "current":snap.current,"projected":review.projected}),
    )
}
