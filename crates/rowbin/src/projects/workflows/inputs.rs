use super::*;

// Keep the same match fingerprints as the register. A sheet revision alone
// says nothing about whether this document's key or matched row changed.
fn matches(db: &Connection, wf: &Workflow, file: &str) -> Result<HashMap<String, String>> {
    let mut q = db.prepare(
        "SELECT l.field,l.signature FROM link_checks l LEFT JOIN project_cells c
        ON l.file=c.file AND l.field=c.field WHERE l.file=? AND c.manual IS NULL ORDER BY l.field",
    )?;
    let mut marks = HashMap::new();
    let mut cursor = q.query([file])?;
    while let Some(row) = cursor.next()? {
        let field: String = row.get(0)?;
        if wf.definition.fields.contains(&field) {
            let sig: String = row.get(1)?;
            if let Some((_, fingerprint)) = sig.split_once(':') {
                marks.insert(field, fingerprint.to_owned());
            }
        }
    }
    Ok(marks)
}

fn rematched(db: &Connection, wf: &Workflow, id: &str, prior: &str) -> Result<bool> {
    // A manual correction removes that field from automatic matching. The
    // correction alone must not bring an unchanged document back for review.
    let previous: HashMap<String, String> = serde_json::from_str(prior)?;
    Ok(matches(db, wf, id)?
        .iter()
        .any(|(field, value)| previous.get(field) != Some(value)))
}
pub(super) fn remember(
    db: &Connection,
    wf: &Workflow,
    file: &str,
    revision: &str,
    skipped: bool,
) -> Result<()> {
    db.execute("INSERT OR REPLACE INTO workflow_inputs(workflow,file,revision,signature,skipped) VALUES(?,?,?,?,?)",
        params![wf.id,file,revision,serde_json::to_string(&matches(db,wf,file)?)?,skipped])?;
    Ok(())
}
pub(super) fn totals(proj: &Project, def: &Definition, rows: &[Value]) -> Result<Value> {
    let mut sums = records::summary(proj, rows, &def.view(proj)?, &json!({"summaries":true}))?.0;
    sums.as_object_mut()
        .unwrap()
        .retain(|k, _| def.fields.contains(k));
    Ok(sums)
}
pub(super) fn seed(db: &Connection, proj: &Project, wf: &Workflow, rows: &[Value]) -> Result<()> {
    db.execute("DELETE FROM workflow_inputs WHERE workflow=?", [&wf.id])?;
    let def = &wf.definition;
    for field in &def.fields {
        let f = records::get_field(proj, field)?;
        if f["type"] == "link" {
            records::validate_lookup(db, proj, &f["lookup"])?;
        }
    }
    for row in rows
        .iter()
        .filter(|r| def.includes(r) && r["state"] == "ready" && r["reviewed"] == r["revision"])
    {
        let reviewed = def.fields.iter().all(|k| {
            let c = &row["cells"][k];
            !c["manual"].is_null() || (c["proposed"].is_null() && c["state"] != "stale")
        });
        if reviewed
            && def
                .required
                .iter()
                .flatten()
                .all(|k| !records::column(row, k).is_null())
        {
            remember(
                db,
                wf,
                required(row, "id")?,
                required(row, "revision")?,
                false,
            )?;
        }
    }
    db.execute(
        "UPDATE project_workflows SET totals=? WHERE id=?",
        params![wf.totals.to_string(), wf.id],
    )?;
    Ok(())
}

pub(super) struct Snapshot {
    pub rows: Vec<Value>,
    pub files: Vec<Value>,
    pub token: String,
    pub requests: usize,
    pub current: Value,
    pub counts: Value,
    pub retry: bool,
    unavailable: Vec<Value>,
}

impl Snapshot {
    pub fn build(
        db: &Connection,
        proj: &Project,
        wf: &Workflow,
        rows: Vec<Value>,
        retry: bool,
    ) -> Result<Self> {
        ensure!(
            wf.compatible(proj),
            "Workflow needs repair. Check its folders, fields and destination view, then save it again."
        );
        let def = &wf.definition;
        let view = def.view(proj)?;
        let mut baseline = db.prepare(
            "SELECT revision,signature,skipped FROM workflow_inputs WHERE workflow=? AND file=?",
        )?;
        let mut files = vec![];
        let mut unavailable = vec![];
        let mut requests = 0;
        let mut counts = json!({"new":0,"changed":0,"matched":0,"unchanged":0,"skipped":0,"retry":0,"unavailable":0});
        let mut fingerprints = vec![];
        let mut sources = HashSet::new();
        for k in &def.fields {
            let field = records::get_field(proj, k)?;
            if field["type"] == "link" {
                let config = &field["lookup"];
                records::validate_lookup(db, proj, config)
                    .context("Check the workflow's linked spreadsheet and headings")?;
                sources.insert(required(config, "file")?);
            }
        }
        for row in &rows {
            let id = required(row, "id")?;
            if sources.contains(id) {
                ensure!(
                    row["state"] == "ready",
                    "Linked spreadsheet changed. Refresh the project."
                );
                fingerprints.push(hash(&serde_json::to_vec(&(&row["id"], &row["revision"]))?));
            }
            if !def.includes(row) {
                continue;
            }
            if row["state"] != "ready" || row["count"] == 0 {
                unavailable.push(json!({"id":id,"name":row["name"],"state":row["state"],"reason":if row["count"]==0{"No indexed text"}else{"Document unavailable"}}));
                continue;
            }
            let revision = required(row, "revision")?;
            let prior: Option<(String, String, bool)> = baseline
                .query_row(params![wf.id, id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .optional()?;
            let change = match prior {
                None => "new",
                Some((rev, _, _)) if rev != revision => "changed",
                Some((_, sig, _)) if !sources.is_empty() && rematched(db, wf, id, &sig)? => {
                    "matched"
                }
                Some((_, _, true)) if retry => "retry",
                Some((_, _, true)) => "skipped",
                _ => "unchanged",
            };
            counts[change] = json!(counts[change].as_u64().unwrap() + 1);
            if matches!(change, "unchanged" | "skipped") {
                continue;
            }
            let mut fields = vec![];
            let mut cells = vec![&row["reviewed"]];
            for filter in view["filters"].as_array().into_iter().flatten() {
                let key = required(filter, "field")?;
                cells.push(if key == "status" {
                    &row["status"]
                } else {
                    &row["cells"][key]
                });
            }
            for key in &def.fields {
                let field = records::get_field(proj, key)?;
                let cell = &row["cells"][key];
                cells.push(cell);
                if let Some(code) = field["currencyField"].as_str() {
                    cells.push(&row["cells"][code]);
                }
                if let Some(dependency) = field["lookup"]["field"]
                    .as_str()
                    .filter(|s| *s != "document")
                {
                    cells.push(&row["cells"][dependency]);
                }
                if change != "matched"
                    && field["type"] != "link"
                    && cell["manual"].is_null()
                    && cell["value"].is_null()
                    && cell["proposed"].is_null()
                {
                    fields.push(key);
                }
            }
            requests += usize::from(!fields.is_empty());
            files.push(json!({"id":id,"name":row["name"],"revision":revision,"kind":row["kind"],"change":change,"fields":fields}));
            fingerprints.push(hash(&serde_json::to_vec(&cells)?));
        }
        counts["unavailable"] = json!(unavailable.len());
        let current = totals(proj, def, &rows)?;
        // Exclude the project epoch: putting a plan in the inbox advances it
        // even though no input or projected total has changed.
        let token = hash(&serde_json::to_vec(&(
            &wf.id,
            wf.version,
            &files,
            &fingerprints,
            &current,
            retry,
        ))?);
        Ok(Self {
            rows,
            files,
            token,
            counts,
            requests,
            current,
            retry,
            unavailable,
        })
    }
    pub fn preview(
        &self,
        db: &Connection,
        proj: &Project,
        wf: &Workflow,
        p: &Value,
    ) -> Result<Value> {
        let pending = wf.pending(db, proj)?;
        let offset = p["offset"].as_u64().unwrap_or(0) as usize;
        let limit = p["limit"].as_u64().unwrap_or(100).clamp(1, 500) as usize;
        let page = |items: &Vec<Value>| {
            items
                .iter()
                .skip(offset)
                .take(limit)
                .cloned()
                .collect::<Vec<_>>()
        };
        let mut out = json!({"workflow":wf.id,"version":wf.version,"preview":self.token,"definition":wf.definition,
            "counts":self.counts,"requests":self.requests,"files":page(&self.files),"total":self.files.len(),"offset":offset,
            "unavailable":page(&self.unavailable),"retrySkipped":self.retry});
        if let Some(id) = pending {
            let plan = page::plan(db, proj, &id)?;
            if p["share"].is_null()
                || (plan["share"] == p["share"] && plan["shareVersion"] == p["shareVersion"])
            {
                out["pending"] = json!(id);
                out["runVersion"] = plan["version"].clone();
            }
            out["busy"] = json!(true);
        }
        if p["share"].is_null() {
            out["previous"] = wf.totals.clone();
            out["current"] = self.current.clone();
        }
        Ok(out)
    }

    pub fn validate(
        &self,
        db: &Connection,
        proj: &Project,
        wf: &Workflow,
        p: &Value,
    ) -> Result<()> {
        ensure!(
            p["preview"] == self.token,
            "Workflow inputs changed. Discard this run and preview again."
        );
        ensure!(
            self.files.len() <= 500,
            "More than 500 documents need review. Narrow the input filter."
        );
        for file in &self.files {
            index::check_source(db, proj, required(file, "id")?, required(file, "revision")?)?;
        }
        for key in &wf.definition.fields {
            let field = records::get_field(proj, key)?;
            if let Some(id) = field["lookup"]["file"].as_str() {
                let source = self
                    .rows
                    .iter()
                    .find(|r| r["id"] == id)
                    .context("Missing linked sheet")?;
                index::check_source(db, proj, id, required(source, "revision")?)?;
            }
        }
        Ok(())
    }
}
