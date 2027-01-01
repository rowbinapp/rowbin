//! Each file has a stable record. Corrections, reviewed values and proposed
//! changes occupy separate slots. Only reviewed values and corrections enter
//! the export and SQL projection.
use super::*;
use std::{
    cmp::Ordering,
    collections::{BTreeMap, HashMap},
};

pub(super) fn text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        _ => v.to_string(),
    }
}
fn valid_date(s: &str) -> bool {
    if s.len() != 10 || !s.is_ascii() || &s[4..5] != "-" || &s[7..8] != "-" {
        return false;
    }
    let (Ok(y), Ok(m), Ok(d)) = (
        s[..4].parse::<u32>(),
        s[5..7].parse::<u32>(),
        s[8..].parse::<u32>(),
    ) else {
        return false;
    };
    let leap = y.is_multiple_of(4) && (!y.is_multiple_of(100) || y.is_multiple_of(400));
    let max = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => 0,
    };
    y > 0 && d > 0 && d <= max
}
pub(super) fn typed(field: &Value, v: &Value) -> Result<Value> {
    ensure!(
        v.is_string() || v.is_boolean() || v.is_number(),
        "Enter a single value"
    );
    let value = text(v);
    let s = value.trim();
    ensure!(
        !s.is_empty() && s.len() <= 4096 && !s.contains('\0'),
        "Enter a value of up to 4,096 bytes"
    );
    match required(field, "type")? {
        "number" | "currency" => {
            let n = s
                .parse::<f64>()
                .context("Enter a number without currency symbols")?;
            ensure!(n.is_finite(), "Enter a finite number");
            Ok(s.parse::<i64>().map_or_else(|_| json!(n), |i| json!(i)))
        }
        "checkbox" => match s.to_lowercase().as_str() {
            "true" | "yes" | "1" => Ok(json!(true)),
            "false" | "no" | "0" => Ok(json!(false)),
            _ => bail!("Choose true or false"),
        },
        "select" => Ok(json!(
            strings(field, "options")?
                .into_iter()
                .find(|x| x.eq_ignore_ascii_case(s))
                .context("Choose a listed option")?
        )),
        "date" => {
            ensure!(valid_date(s), "Use a real date in YYYY-MM-DD format");
            Ok(json!(s))
        }
        "text" | "link" => Ok(json!(s)),
        _ => bail!("Unknown field type"),
    }
}

fn object(s: Option<String>) -> Result<Value> {
    s.as_deref().map(decode).unwrap_or(Ok(Value::Null))
}
fn cell(accepted: Value, proposed: Value, manual: Value, rev: &Value, ready: bool) -> Value {
    let current = ready && accepted["revision"] == *rev && accepted["superseded"] != true;
    let state = if !manual.is_null() {
        "manual"
    } else if !ready || (!accepted.is_null() && !current) {
        "stale"
    } else if !proposed.is_null() {
        proposed["state"].as_str().unwrap_or("unverified")
    } else if current {
        "accepted"
    } else {
        "empty"
    };
    let value = if !manual.is_null() {
        &manual["value"]
    } else if current {
        &accepted["value"]
    } else {
        &Value::Null
    };
    json!({"state":state,"value":value,"manual":manual,"accepted":accepted,"proposed":proposed})
}
fn effective(
    db: &Connection,
    proj: &Project,
    file: &str,
    field: &str,
    revision: &str,
) -> Result<Value> {
    let pair: Option<(Option<String>, Option<String>)> = db
        .query_row(
            "SELECT accepted,manual FROM project_cells WHERE file=? AND field=?",
            params![file, field],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((accepted, manual)) = pair else {
        return Ok(Value::Null);
    };
    let data = object(accepted)?;
    Ok(if let Some(correction) = manual {
        decode(&correction)?["value"].clone()
    } else if data["revision"] == revision
        && data["superseded"] != true
        && index::check_link(db, proj, &data).is_ok()
    {
        data["value"].clone()
    } else {
        Value::Null
    })
}
pub(super) fn propose(db: &Connection, file: &str, field: &str, proposal: &Value) -> Result<()> {
    db.execute("INSERT INTO project_cells(file,field,proposed) VALUES(?,?,?) ON CONFLICT(file,field) DO UPDATE SET proposed=excluded.proposed",
       params![file,field,proposal.to_string()])?;
    Ok(())
}
pub(super) fn row_status(row: &Value) -> &str {
    let state = row["state"].as_str().unwrap_or("error");
    if state != "ready" {
        return state;
    }
    let cells = row["cells"].as_object().unwrap();
    if cells.values().any(|c| !c["proposed"].is_null()) {
        return "review";
    }
    if row["reviewed"] == "" {
        return "new";
    }
    if row["reviewed"] != row["revision"] || cells.values().any(|c| c["state"] == "stale") {
        return "stale";
    }
    "ready"
}
pub(super) fn column<'a>(row: &'a Value, key: &str) -> &'a Value {
    match key {
        "document" => &row["name"],
        "kind" | "status" => &row[key],
        "_id" => &row["id"],
        _ => &row["cells"][key]["value"],
    }
}
fn compare(a: &Value, b: &Value) -> Ordering {
    match (a.as_f64(), b.as_f64()) {
        (Some(a), Some(b)) => a.total_cmp(&b),
        _ => text(a).to_lowercase().cmp(&text(b).to_lowercase()),
    }
}
pub(super) fn matches_filter(row: &Value, f: &Value) -> bool {
    let field = f["field"].as_str().unwrap();
    let value = column(row, field);
    let rhs = &f["value"];
    let mut right = rhs.clone();
    if value.is_number()
        && let Some(n) = rhs.as_str().and_then(|s| s.parse::<f64>().ok())
    {
        right = json!(n)
    }
    match f["op"].as_str().unwrap() {
        "empty" => value.is_null() || value == "",
        "filled" => !value.is_null() && value != "",
        "unverified" => !matches!(
            row["cells"][field]["state"].as_str(),
            Some("manual" | "accepted")
        ),
        "contains" => text(value)
            .to_lowercase()
            .contains(&text(rhs).to_lowercase()),
        "is" => compare(value, &right).is_eq(),
        "not" => !compare(value, &right).is_eq(),
        "gt" => !value.is_null() && compare(value, &right).is_gt(),
        "lt" => !value.is_null() && compare(value, &right).is_lt(),
        "gte" => !value.is_null() && compare(value, &right).is_ge(),
        "lte" => !value.is_null() && compare(value, &right).is_le(),
        _ => false,
    }
}
pub(super) fn view(proj: &Project, p: &Value) -> Result<Value> {
    let selection = match p["view"].as_str() {
        Some("all" | "") => json!({}),
        Some(id) => array(&proj.layout, "views")?
            .iter()
            .find(|v| v["id"] == id)
            .context("Unknown saved view")?
            .clone(),
        None if p["view"].is_object() => p["view"].clone(),
        None if p["view"].is_null() => json!({}),
        _ => bail!("Choose a saved view or a view definition"),
    };
    page::view(&selection, proj.fields())?;
    Ok(selection)
}
pub(super) fn unfiltered(store: &Store, proj: &Project, p: &Value) -> Result<Vec<Value>> {
    let one = p["file"].as_str();
    let mut result = vec![];
    {
        let db = store.db()?;
        let current = load(&db, &proj.id)?;
        current.check(p)?;
        ensure!(
            current.version == proj.version,
            "View changed. Reload this project."
        );
        let mut files=db.prepare("SELECT id,path,name,kind,revision,state,error,count,reviewed,updated FROM project_files
            WHERE project=?1 AND (?2 IS NULL OR id=?2) ORDER BY name COLLATE NOCASE,path")?;
        let mut cells =
            db.prepare("SELECT field,accepted,proposed,manual FROM project_cells WHERE file=?")?;
        let mut cursor = files.query(params![proj.id, one])?;
        let mut size = 0;
        while let Some(r) = cursor.next()? {
            let file: String = r.get(0)?;
            let revision = json!(r.get::<_, String>(4)?);
            let state: String = r.get(5)?;
            let mut row = json!({"id":file,"path":r.get::<_,String>(1)?,"name":r.get::<_,String>(2)?,
                "kind":r.get::<_,String>(3)?,"revision":revision,"state":state,"error":r.get::<_,Option<String>>(6)?,
                "count":r.get::<_,i64>(7)?,"reviewed":r.get::<_,String>(8)?,"updated":r.get::<_,i64>(9)?,"cells":{}});
            if !proj.fields().is_empty() {
                let mut vals = cells.query([&file])?;
                while let Some(c) = vals.next()? {
                    let field: String = c.get(0)?;
                    let accepted: Option<String> = c.get(1)?;
                    let proposed: Option<String> = c.get(2)?;
                    let manual: Option<String> = c.get(3)?;
                    size += accepted.as_deref().unwrap_or("").len()
                        + proposed.as_deref().unwrap_or("").len()
                        + manual.as_deref().unwrap_or("").len();
                    ensure!(
                        size <= 64 * 1024 * 1024,
                        "Register exceeds 64 MiB. Select an individual record."
                    );
                    row["cells"][field] = cell(
                        object(accepted)?,
                        object(proposed)?,
                        object(manual)?,
                        &revision,
                        state == "ready",
                    );
                }
            }
            row["status"] = json!(row_status(&row));
            result.push(row);
        }
    }
    let mut changed = HashSet::new();
    for row in &mut result {
        if row["state"] == "ready"
            && index::current(
                store,
                proj,
                required(row, "id")?,
                required(row, "revision")?,
            )
            .is_err()
        {
            row["state"] = json!("conflict");
            row["status"] = json!("conflict");
            row["error"] = json!("File changed. Waiting for the next scan.");
            changed.insert(required(row, "id")?.to_string());
            for cell in row["cells"].as_object_mut().unwrap().values_mut() {
                if cell["manual"].is_null() {
                    cell["value"] = Value::Null;
                    cell["state"] = json!("stale");
                }
            }
        }
    }
    let references = proj
        .fields()
        .iter()
        .filter(|f| f["type"] == "link")
        .filter_map(|f| f["lookup"]["file"].as_str())
        .collect::<HashSet<_>>();
    // A detail request may not include the referenced sheet among its rows.
    // Verify every cited sheet revision, even while indexing is paused.
    let mut valid_refs = HashMap::new();
    for row in &mut result {
        row["reference"] = json!(references.contains(required(row, "id")?));
        for c in row["cells"].as_object_mut().unwrap().values_mut() {
            for slot in ["accepted", "proposed"] {
                let candidate = &c[slot];
                let Some(source) = candidate["source"].as_str() else {
                    continue;
                };
                let Some(rev) = candidate["evidence"]["revision"].as_str() else {
                    continue;
                };
                let key = (source.to_owned(), rev.to_owned());
                let valid = *valid_refs.entry(key).or_insert_with(|| {
                    !changed.contains(source) && index::current(store, proj, source, rev).is_ok()
                });
                if !valid {
                    if slot == "accepted" && c["manual"].is_null() {
                        c["state"] = json!("stale");
                        c["value"] = Value::Null;
                    } else if slot == "proposed" {
                        c["proposed"]["state"] = json!("unsupported");
                        c["proposed"]["reason"] =
                            json!("Linked sheet changed. Refresh the project.");
                    }
                }
            }
        }
        row["status"] = json!(row_status(row));
    }
    Ok(result)
}

fn rows(store: &Store, proj: &Project, p: &Value, view: &Value) -> Result<Vec<Value>> {
    Ok(select_rows(
        unfiltered(store, proj, p)?,
        p,
        view,
        !proj.fields().is_empty(),
    ))
}
fn select_rows(mut result: Vec<Value>, p: &Value, view: &Value, has_fields: bool) -> Vec<Value> {
    let query = p["filter"].as_str().unwrap_or("").to_lowercase();
    result.retain(|r| {
        (p["review"] != true || (r["status"] != "ready" && (has_fields || r["status"] != "new")))
            && (p["kind"].as_str().is_none_or(|kind| r["kind"] == kind))
            && (p["status"].as_str().is_none_or(|s| r["status"] == s))
            && (query.is_empty()
                || text(&r["name"]).to_lowercase().contains(&query)
                || r["cells"]
                    .as_object()
                    .unwrap()
                    .values()
                    .any(|c| text(&c["value"]).to_lowercase().contains(&query)))
            && view["filters"]
                .as_array()
                .is_none_or(|filters| filters.iter().all(|f| matches_filter(r, f)))
    });
    for (key, desc) in [("sort", view["desc"] == true), ("group", false)] {
        if let Some(field) = view[key].as_str().filter(|s| !s.is_empty()) {
            result.sort_by(|a, b| {
                let ord = compare(column(a, field), column(b, field));
                if desc { ord.reverse() } else { ord }
            })
        }
    }
    result
}
pub(super) fn summary(
    proj: &Project,
    records: &[Value],
    v: &Value,
    p: &Value,
) -> Result<(Value, Value, usize)> {
    let mut sums = json!({});
    let mut pending_sums = json!({});
    let mut pending = 0;
    if p["summaries"] == true {
        let filter = p["filter"].as_str().unwrap_or_default().to_lowercase();
        let fields: Vec<_> = proj
            .fields()
            .iter()
            .filter(|f| matches!(f["type"].as_str(), Some("number" | "currency")))
            .collect();
        let mut included = vec![BTreeMap::<String, f64>::new(); fields.len()];
        let mut excluded = included.clone();
        for row in records {
            let (section, _, _) = calculation::issue(proj, row, &v["filters"], &filter, &p["kind"]);
            if section == "filtered" {
                continue;
            }
            let review = section == "review";
            pending += usize::from(review);
            if row["state"] == "missing" {
                continue;
            }
            let amounts = if review { &mut excluded } else { &mut included };
            for (field, units) in fields.iter().zip(amounts) {
                if let Some(n) = column(row, required(field, "id")?).as_f64() {
                    let code = calculation::currency(field, row).unwrap_or_default();
                    if code != "Unknown" {
                        let total = units.entry(code).or_default();
                        *total += n;
                        ensure!(total.is_finite(), "Calculation exceeds numeric range");
                    }
                }
            }
        }
        for (i, f) in fields.iter().enumerate() {
            let key = required(f, "id")?;
            sums[key] = json!(included[i]);
            pending_sums[key] = json!(excluded[i]);
        }
    }
    Ok((sums, pending_sums, pending))
}
pub(super) fn read(store: &Store, proj: &Project, p: &Value) -> Result<Value> {
    let v = view(proj, p)?;
    let limit = p["limit"].as_u64().unwrap_or(100).clamp(1, 500) as usize;
    let offset = p["offset"].as_u64().unwrap_or(0).min(50000) as usize;
    let records = unfiltered(store, proj, p)?;
    let (sums, pending_sums, pending) = summary(proj, &records, &v, p)?;
    let all = select_rows(records, p, &v, !proj.fields().is_empty());
    let total = all.len();
    let count = all.iter().filter(|r| r["state"] != "missing").count();
    let mut items = vec![];
    let mut bytes = 0usize;
    for mut row in all.into_iter().skip(offset).take(limit) {
        if p["projectGrant"].is_string() {
            // The desktop keeps earlier source text for comparison. A scoped MCP
            // client only needs values and evidence from the current sources.
            let ready = row["state"] == "ready";
            let revision = row["revision"].clone();
            for cell in row["cells"].as_object_mut().unwrap().values_mut() {
                if cell["state"] != "accepted"
                    && (cell["value"].is_null() || !cell["manual"].is_null())
                {
                    cell["accepted"] = Value::Null;
                }
                let proposed = &cell["proposed"];
                if !ready
                    || proposed["revision"] != revision
                    || (proposed["source"].is_string() && proposed["state"] == "unsupported")
                {
                    cell["proposed"] = Value::Null;
                }
            }
        }
        bytes += serde_json::to_vec(&row)?.len();
        if bytes > 16 * 1024 * 1024 && !items.is_empty() {
            break;
        }
        items.push(row)
    }
    Ok(
        json!({"sums":sums,"pendingSums":pending_sums,"pending":pending,"count":count,"items":items,"view":v,"total":total,"offset":offset,"fields":proj.fields(),"epoch":proj.epoch,"version":proj.version}),
    )
}
pub(super) fn chart(store: &Store, proj: &Project, p: &Value) -> Result<Value> {
    let group = required(p, "group")?;
    let field = p["value"].as_str().filter(|s| !s.is_empty());
    ensure!(
        matches!(group, "document" | "kind" | "status") || get_field(proj, group).is_ok(),
        "Choose a register column to group by"
    );
    if let Some(field) = field {
        ensure!(
            matches!(
                get_field(proj, field)?["type"].as_str(),
                Some("currency" | "number")
            ),
            "Choose a numeric field to sum"
        );
    }
    let mut values = BTreeMap::<String, f64>::new();
    let mut currencies = HashSet::new();
    for row in rows(store, proj, p, &view(proj, p)?)? {
        if row["state"] == "missing" {
            continue;
        }
        if let Some(id) = field
            && !column(&row, id).is_null()
            && let Some(code) = calculation::currency(get_field(proj, id)?, &row)
        {
            ensure!(
                code != "Unknown",
                "Resolve missing currencies before plotting this sum."
            );
            currencies.insert(code);
            ensure!(
                currencies.len() == 1 || get_field(proj, id)?["currencyField"] == group,
                "Group by currency or filter to one currency before plotting."
            );
        }
        let mut k = text(column(&row, group));
        if k.is_empty() {
            k = "Unassigned".to_string()
        }
        *values.entry(k).or_default() +=
            field.map_or(1., |k| column(&row, k).as_f64().unwrap_or(0.));
    }
    let mut groups = values
        .into_iter()
        .map(|(label, value)| json!({"label":label,"value":value}))
        .collect::<Vec<_>>();
    groups.sort_by(|a, b| compare(&b["value"], &a["value"]));
    Ok(json!(groups))
}

struct Lookup {
    key: usize,
    display: usize,
    revision: String,
    sheet: String,
}
fn lookup(db: &Connection, proj: &Project, config: &Value) -> Result<Lookup> {
    let file = required(config, "file")?;
    let sheet = config["sheet"].as_str().unwrap_or("");
    let (rev,columns):(String,String)=db.query_row("SELECT f.revision,p.cells FROM project_files f JOIN passages p ON p.file=f.id
        WHERE f.id=? AND f.project=? AND f.state='ready' AND p.sheet=? AND p.part=1 AND p.method='cells'",
        params![file,proj.id,sheet],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.context("Choose an indexed sheet with headings in the first row")?;
    let header = serde_json::from_str::<Vec<String>>(&columns)?;
    let index = |name: &str| -> Result<usize> {
        let mut it = header
            .iter()
            .enumerate()
            .filter(|(_, s)| s.as_str() == name);
        let (i, _) = it.next().context("Column missing in the linked sheet")?;
        ensure!(it.next().is_none(), "Choose a column with a unique heading");
        Ok(i)
    };
    Ok(Lookup {
        key: index(required(config, "key")?)?,
        display: index(required(config, "display")?)?,
        revision: rev,
        sheet: sheet.into(),
    })
}
pub(super) fn validate_lookup(db: &Connection, proj: &Project, config: &Value) -> Result<()> {
    lookup(db, proj, config)?;
    Ok(())
}
pub(super) fn matches_for(
    db: &Connection,
    proj: &Project,
    config: &Value,
) -> Result<(String, HashMap<String, Value>)> {
    let sheet = lookup(db, proj, config)?;
    let file = required(config, "file")?;
    let mut q=db.prepare("SELECT part,cells,location FROM passages WHERE file=? AND sheet=? AND part>1 ORDER BY part")?;
    let mut rows = q.query(params![file, sheet.sheet])?;
    let mut matches = HashMap::new();
    while let Some(r) = rows.next()? {
        let part = r.get::<_, i64>(0)? as usize;
        let cells: Vec<String> = serde_json::from_str(&r.get::<_, String>(1)?)?;
        let Some(key) = cells
            .get(sheet.key)
            .map(|v| v.trim().to_lowercase())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if let Some(prev) = matches.get_mut(&key) {
            *prev = json!({"state":"ambiguous","reason":"Multiple rows match this key"});
            continue;
        }
        let data = cells
            .get(sheet.display)
            .map(|s| s.trim())
            .unwrap_or_default();
        let candidate = if data.is_empty() || data.len() > 4096 {
            json!({"state":"missing","reason":"Matched row has no usable value"})
        } else {
            json!({"state":"verified","value":data,"evidence":{"file":file,"sheet":sheet.sheet,"part":part,"location":r.get::<_,String>(2)?,
                "cell":crate::formats::address(part-1,sheet.display),"keyCell":crate::formats::address(part-1,sheet.key),
                "quote":data,"revision":sheet.revision,"method":"lookup"}})
        };
        matches.insert(key, candidate);
    }
    Ok((sheet.revision, matches))
}

pub(super) fn link_candidate(
    index: &HashMap<String, Value>,
    value: &str,
    source: &str,
    version: &str,
    rev: &str,
) -> Value {
    let mut proposal=index.get(&value.trim().to_lowercase()).cloned().unwrap_or_else(||json!({"state":"missing","reason":
                if version.starts_with("Unavailable:"){version}else if value.is_empty(){"Choose a key for this record"}else{"No row matches this key"}}));
    proposal["revision"] = json!(rev);
    proposal["key"] = json!(value);
    proposal["source"] = json!(source);
    proposal["sourceRevision"] = json!(version);
    proposal
}

/// A reviewed key or a changed reference table can suggest a new value.
/// A changed non-key column leaves the match intact. Unchanged matches get
/// a fresh source reference without creating spurious prompts.
pub(super) fn links(
    db: &Connection,
    proj: &Project,
    target: Option<&str>,
    changed: Option<&str>,
) -> Result<()> {
    let targets = target.map(|t| HashSet::from([t]));
    refresh_links(db, proj, targets.as_ref(), changed)
}

pub(super) fn refresh_links(
    db: &Connection,
    proj: &Project,
    targets: Option<&HashSet<&str>>,
    changed: Option<&str>,
) -> Result<()> {
    for f in proj.fields().iter().filter(|f| f["type"] == "link") {
        let column = required(f, "id")?;
        let config = &f["lookup"];
        let source = required(config, "file")?;
        let key = required(config, "field")?;
        let subset = if changed == Some(source) {
            None
        } else {
            targets
        };
        let one = subset
            .filter(|ids| ids.len() == 1)
            .and_then(|ids| ids.iter().next().copied());
        let mut q=db.prepare("SELECT id,name,revision FROM project_files WHERE project=?1 AND state='ready' AND id!=?2 AND (?3 IS NULL OR id=?3)")?;
        let mut cursor = q.query(params![proj.id, source, one])?;
        // Read the mapping once for a bulk review, and only if a key or
        // the sheet has actually changed.
        let version = lookup(db, proj, config)
            .map(|s| s.revision)
            .unwrap_or_else(|e| format!("Unavailable: {e}"));
        let mut index = None;
        while let Some(row) = cursor.next()? {
            let id: String = row.get(0)?;
            if subset.is_some_and(|s| !s.contains(id.as_str())) {
                continue;
            }
            let rev: String = row.get(2)?;
            let value = if key == "document" {
                row.get(1)?
            } else {
                text(&effective(db, proj, &id, key, &rev)?)
            };
            let checked: Option<String> = db
                .query_row(
                    "SELECT signature FROM link_checks WHERE file=? AND field=?",
                    params![id, column],
                    |r| r.get(0),
                )
                .optional()?;
            if value.is_empty() && checked.is_none() {
                continue;
            }
            let stamp =
                crate::store::hash(json!([config, &version, value, rev]).to_string().as_bytes());
            let previous = checked.as_deref().and_then(|s| s.split_once(':'));
            if previous.is_some_and(|(old, _)| old == stamp) {
                continue;
            }
            if index.is_none() {
                index = Some(if version.starts_with("Unavailable:") {
                    HashMap::new()
                } else {
                    matches_for(db, proj, config)?.1
                });
            }
            let mut proposal =
                link_candidate(index.as_ref().unwrap(), &value, source, &version, &rev);
            // Ignore unrelated edits elsewhere on the sheet. Keep a rejection
            // dismissed, and refresh the evidence of an unchanged match.
            let fingerprint = crate::store::hash(
                json!([
                    config,
                    value,
                    rev,
                    proposal["state"],
                    proposal["value"],
                    proposal["reason"],
                    proposal["evidence"]["sheet"],
                    proposal["evidence"]["keyCell"],
                    proposal["evidence"]["cell"]
                ])
                .to_string()
                .as_bytes(),
            );
            db.execute("INSERT INTO link_checks(file,field,signature) VALUES(?,?,?) ON CONFLICT(file,field) DO UPDATE SET signature=excluded.signature",
                params![id,column,format!("{stamp}:{fingerprint}")])?;
            if previous.is_some_and(|(_, old)| old == fingerprint) {
                db.execute("UPDATE project_cells SET
                    accepted=CASE WHEN accepted IS NOT NULL AND json_extract(accepted,'$.superseded') IS NOT 1 THEN json_set(accepted,'$.sourceRevision',?1,'$.evidence.revision',?1) ELSE accepted END,
                    proposed=CASE WHEN json_type(proposed,'$.evidence')='object' THEN json_set(proposed,'$.sourceRevision',?1,'$.evidence.revision',?1)
                        ELSE json_set(proposed,'$.sourceRevision',?1) END
                    WHERE file=?2 AND field=?3",params![version,id,column])?;
                continue;
            }
            proposal["run"] = json!(uid());
            db.execute("UPDATE project_cells SET accepted=json_set(accepted,'$.superseded',json('true')) WHERE file=? AND field=? AND accepted IS NOT NULL",params![id,column])?;
            propose(db, &id, column, &proposal)?;
            history(db, &proj.id, Some(&id), Some(column), "matched", &proposal)?;
        }
    }
    Ok(())
}

pub(super) fn get_field<'a>(proj: &'a Project, id: &str) -> Result<&'a Value> {
    proj.fields()
        .iter()
        .find(|f| f["id"] == id)
        .context("Unknown field")
}
fn assert_revision(db: &Connection, proj: &Project, file: &str, rev: &str) -> Result<()> {
    ensure!(db.query_row("SELECT EXISTS(SELECT 1 FROM project_files WHERE project=? AND id=? AND revision=? AND state='ready')",
        params![proj.id,file,rev],|r|r.get::<_,bool>(0))?,"File changed. Review the current revision.");
    Ok(())
}
pub(super) fn manual(store: &Store, p: &Value) -> Result<Value> {
    let proj = project(store, p)?;
    let file = required(p, "file")?;
    let field = required(p, "field")?;
    let revision = required(p, "revision")?;
    index::current(store, &proj, file, revision)?;
    let mut db = store.db()?;
    let tx = db.transaction()?;
    assert_revision(&tx, &proj, file, revision)?;
    ensure!(
        load(&tx, &proj.id)?.version == proj.version,
        "Project changed, reopen the record"
    );
    let schema = get_field(&proj, field)?;
    let before = effective(&tx, &proj, file, field, revision)?;
    if let Some(prev) = p.get("before") {
        ensure!(prev == &before, "Value changed while you were editing")
    }
    let corrected = if p["reset"] == true {
        None
    } else {
        Some(json!({"value":if p["value"].is_null(){Value::Null}else{typed(schema,&p["value"])?},"revision":revision,"method":"manual","updated":now()}).to_string())
    };
    tx.execute("INSERT INTO project_cells(file,field,manual) VALUES(?,?,?) ON CONFLICT(file,field) DO UPDATE SET manual=excluded.manual,proposed=CASE WHEN excluded.manual IS NULL THEN proposed ELSE NULL END",
        params![file,field,corrected])?;
    tx.execute(
        "UPDATE project_files SET reviewed=? WHERE id=?",
        params![revision, file],
    )?;
    let after = effective(&tx, &proj, file, field, revision)?;
    history(
        &tx,
        &proj.id,
        Some(file),
        Some(field),
        if corrected.is_some() {
            "corrected"
        } else {
            "reset"
        },
        &json!({"before":before,"after":after,"revision":revision}),
    )?;
    links(&tx, &proj, Some(file), None)?;
    touch(&tx, &proj.id)?;
    tx.commit()?;
    Ok(
        json!({"file":file,"field":field,"value":after,"before":before,"manual":corrected.is_some()}),
    )
}

pub(super) fn review(store: &Store, p: &Value) -> Result<Value> {
    let proj = project(store, p)?;
    let decision = required(p, "decision")?;
    ensure!(
        matches!(decision, "accept" | "reject" | "dismiss" | "forget"),
        "Choose accept, reject, dismiss, or forget"
    );
    let items = array(p, "entries")?;
    ensure!(
        (1..=500).contains(&items.len()),
        "Review 1 to 500 records at a time"
    );
    let mut checked = HashSet::new();
    for entry in items {
        let file = required(entry, "file")?;
        if decision != "forget" {
            index::current(store, &proj, file, required(entry, "revision")?)?;
        }
        ensure!(
            checked.insert((file, entry["field"].as_str())),
            "Duplicate review item"
        );
    }
    let mut db = store.db()?;
    let tx = db.transaction()?;
    let current = load(&tx, &proj.id)?;
    ensure!(
        current.version == proj.version,
        "Project changed, reopen the review"
    );
    let mut count = 0;
    let mut unverified = 0;
    let mut accepted_files = HashSet::new();
    for entry in items {
        let file = required(entry, "file")?;
        let field = entry["field"].as_str();
        if decision == "forget" {
            ensure!(
                tx.execute(
                    "DELETE FROM project_files WHERE id=? AND project=? AND state='missing'",
                    params![file, proj.id]
                )? == 1,
                "Only missing files can be forgotten"
            );
            history(&tx, &proj.id, Some(file), None, "forgotten", entry)?;
            count += 1;
            continue;
        }
        let revision = required(entry, "revision")?;
        assert_revision(&tx, &proj, file, revision)?;
        if matches!(decision, "accept" | "reject") {
            ensure!(
                p["epoch"] == current.epoch || (field.is_some() && entry["run"].is_string()),
                "Suggestions changed. Review the latest values."
            );
            let mut q=tx.prepare("SELECT field,accepted,proposed FROM project_cells WHERE file=?1 AND proposed IS NOT NULL AND (?2 IS NULL OR field=?2)")?;
            let proposals = q
                .query_map(params![file, field], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            ensure!(
                !proposals.is_empty() || field.is_none(),
                "This field was already reviewed"
            );
            if proposals.is_empty() {
                continue;
            }
            for (key, prior, data) in proposals {
                let suggestion = decode(&data)?;
                ensure!(
                    suggestion["revision"] == revision
                        && (entry["run"].is_null() || entry["run"] == suggestion["run"]),
                    "Suggestion changed. Review it again."
                );
                let accept = decision == "accept";
                if accept && suggestion["state"] != "verified" {
                    unverified += 1;
                    continue;
                }
                if accept {
                    index::check_link(&tx, &proj, &suggestion)?;
                    accepted_files.insert(file);
                }
                let before = object(prior)?;
                // Keep the old value only while it still represents the current
                // source. A rejected stale value remains available in history.
                let after = if accept {
                    Some(data)
                } else if before["revision"] == revision && before["superseded"] != true {
                    Some(before.to_string())
                } else {
                    None
                };
                tx.execute(
                    "UPDATE project_cells SET accepted=?,proposed=NULL WHERE file=? AND field=?",
                    params![after, file, key],
                )?;
                history(
                    &tx,
                    &proj.id,
                    Some(file),
                    Some(&key),
                    if accept { "accepted" } else { "rejected" },
                    &json!({"before":before,"candidate":suggestion}),
                )?;
                count += 1;
            }
        } else {
            ensure!(!tx.query_row("SELECT EXISTS(SELECT 1 FROM project_cells WHERE file=? AND proposed IS NOT NULL)",[file],|r|r.get::<_,bool>(0))?,"Review pending suggestions first");
            // Marking a changed document reviewed must not revive stale
            // accepted data or silently erase it from the audit trail.
            let old = crate::store::json_rows(&tx,
                "SELECT json_object('field',field,'previous',json(accepted)) FROM project_cells
                WHERE file=? AND manual IS NULL AND accepted IS NOT NULL AND (json_extract(accepted,'$.revision')!=? OR json_extract(accepted,'$.superseded')=1)",
                params![file,revision])?;
            for expired in old {
                let field = required(&expired, "field")?;
                history(
                    &tx,
                    &proj.id,
                    Some(file),
                    Some(field),
                    "retired",
                    &expired["previous"],
                )?;
                tx.execute(
                    "UPDATE project_cells SET accepted=NULL WHERE file=? AND field=?",
                    params![file, field],
                )?;
            }
            history(&tx, &proj.id, Some(file), None, "dismissed", entry)?;
            count += 1;
        }
        tx.execute(
            "UPDATE project_files SET reviewed=? WHERE id=?",
            params![revision, file],
        )?;
    }
    if !accepted_files.is_empty() {
        refresh_links(&tx, &proj, Some(&accepted_files), None)?;
    }
    touch(&tx, &proj.id)?;
    tx.commit()?;
    Ok(json!({"reviewed":count,"unverified":unverified}))
}

pub(super) fn table(
    store: &Store,
    proj: &Project,
    p: &Value,
    export: bool,
) -> Result<(Vec<String>, Vec<Vec<Value>>)> {
    let v = view(proj, p)?;
    let hidden = v["hidden"].as_array();
    let mut columns = vec![
        ("_id", "_id"),
        ("document", "document"),
        ("kind", "kind"),
        ("status", "status"),
    ];
    for f in proj.fields() {
        columns.push((required(f, "id")?, required(f, "label")?))
    }
    if export {
        columns
            .retain(|(id, _)| *id != "_id" && !hidden.is_some_and(|h| h.iter().any(|s| s == id)));
    }
    let headers = columns.iter().map(|(_, label)| label.to_string()).collect();
    let mut data = vec![];
    for row in rows(store, proj, p, &v)? {
        if row["state"] == "missing" {
            continue;
        }
        data.push(
            columns
                .iter()
                .map(|(id, _)| column(&row, id).clone())
                .collect(),
        );
    }
    Ok((headers, data))
}
fn safe_text(v: &Value) -> String {
    let s = text(v);
    if v.is_string()
        && s.trim_start()
            .starts_with(['=', '+', '-', '@', '＝', '＋', '－', '＠'])
    {
        format!("'{s}")
    } else {
        s
    }
}
pub(super) fn export(store: &Store, proj: &Project, p: &Value) -> Result<Value> {
    use betteroffice_xlsx::{CalculationOptions, CellInput, CellRef, SheetId, Workbook};
    let dest = Path::new(required(p, "destination")?);
    ensure!(dest.is_absolute(), "Select a destination path");
    let (headers, data) = table(store, proj, p, true)?;
    let heading = headers
        .iter()
        .cloned()
        .map(Value::String)
        .collect::<Vec<_>>();
    let rows = std::iter::once(&heading).chain(data.iter());
    let ext = dest
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();
    let bytes = match ext.as_str() {
        "csv" | "tsv" => {
            let mut w = csv::WriterBuilder::new()
                .delimiter(if ext == "tsv" { b'\t' } else { b',' })
                .from_writer(Vec::new());
            for row in rows {
                w.write_record(row.iter().map(safe_text))?;
            }
            w.into_inner()?
        }
        "xlsx" => {
            let mut book = Workbook::open(&crate::formats::blank("xlsx")?)?;
            let mut edits = vec![];
            for (r, row) in rows.enumerate() {
                for (c, v) in row.iter().enumerate() {
                    if !v.is_null() {
                        edits.push(CellInput {
                            cell: CellRef::new(r as u32, c as u32),
                            input: safe_text(v),
                        });
                    }
                }
            }
            book.edit_cells(SheetId(0), &edits, CalculationOptions::default())?;
            let (bytes, warnings) = book.save_with_warnings()?;
            ensure!(
                warnings.is_empty(),
                "Workbook reported a save warning: {warnings:?}"
            );
            bytes
        }
        _ => bail!("Export to a new CSV, TSV or XLSX file"),
    };
    crate::store::persist(dest, "", &bytes)?;
    Ok(json!({"path":dest,"rows":data.len(),"columns":headers}))
}

pub(super) fn selection(store: &Store, proj: &Project, p: &Value) -> Result<Vec<Value>> {
    let selected = if !p["files"].is_null() {
        let ids = strings(p, "files")?;
        ensure!(!ids.is_empty(), "Select at least one document");
        Some(ids.into_iter().collect::<HashSet<_>>())
    } else {
        None
    };
    let mut files = vec![];
    for row in rows(store, proj, p, &view(proj, p)?)? {
        let id = required(&row, "id")?;
        if row["state"] != "ready"
            || row["count"] == 0
            || selected.as_ref().is_some_and(|ids| !ids.contains(id))
            || (selected.is_none() && row["reference"] == true)
            || (p["changedOnly"] == true
                && !matches!(row["status"].as_str(), Some("new" | "stale")))
        {
            continue;
        }
        files.push(json!({"id":id,"name":row["name"],"kind":row["kind"],"revision":row["revision"],"count":row["count"]}));
    }
    if let Some(ids) = selected {
        ensure!(
            ids.len() == files.len(),
            "One of the selected documents is unavailable or outside this view"
        );
    }
    ensure!(
        !files.is_empty(),
        "Choose indexed documents with readable text. Check the index and any view filters."
    );
    ensure!(
        files.len() <= 5000,
        "Limit this batch to 5,000 documents using a view or selection"
    );
    // Spread the preview over different formats and lengths where possible.
    let mut types = HashSet::new();
    for i in 0..3.min(files.len()) {
        let pos = files[i..]
            .iter()
            .position(|item| !types.contains(&item["kind"]))
            .map(|n| n + i)
            .unwrap_or_else(|| {
                if i == 1 {
                    files.len() / 2
                } else {
                    files.len() - 1
                }
            });
        files.swap(i, pos);
        types.insert(files[i]["kind"].clone());
    }
    Ok(files)
}
pub(super) fn context(db: &Connection, proj: &Project, file: &str, rev: &str) -> Result<Value> {
    let mut data = json!({});
    for field in proj.fields() {
        let v = effective(db, proj, file, required(field, "id")?, rev)?;
        if !v.is_null() {
            data[required(field, "label")?] = v;
        }
    }
    Ok(data)
}
