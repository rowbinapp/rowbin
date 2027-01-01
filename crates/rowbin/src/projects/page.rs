//! Layouts are versioned. A model can append a proposal, never overwrite a
//! page or approve its own changes. The stored diff is also the approval input.
use super::*;

pub(super) fn initial(store: &Store, p: &Value) -> Result<Value> {
    let fields = match p.get("starter") {
        None => json!([]),
        Some(starter) if starter == "invoices" => json!([
            {"id":"supplier","label":"Supplier","type":"text"},
            {"id":"invoice_number","label":"Invoice number","type":"text"},
            {"id":"invoice_date","label":"Invoice date","type":"date","instruction":"Use the issue date, not the due date."},
            {"id":"due_date","label":"Due date","type":"date"},
            {"id":"total","label":"Total","type":"currency","currencyField":"currency"},
            {"id":"currency","label":"Currency","type":"text","instruction":"Use the three-letter currency code printed on the invoice."}
        ]),
        Some(_) => bail!("Unknown project starter"),
    };
    let layout = json!({
        "fields":fields,"views":[],"languages":crate::pdf::packs::resolve(store, p)?.comma,
        "blocks":[{"type":"text","id":uid(),"text":""},{"type":"view","id":uid(),"view":"all"}]
    });
    validate(store.home(), &layout, true)?;
    Ok(layout)
}
pub(super) fn identifier(s: &str) -> Result<&str> {
    ensure!(
        s.len() <= 100
            && !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
            && !matches!(s, "__proto__" | "constructor" | "prototype"),
        "Use a short identifier with letters, numbers, hyphens or underscores"
    );
    Ok(s)
}
pub(super) fn properties(value: &Value, strings: &[&str], flags: &[&str]) -> Result<()> {
    ensure!(value.is_object(), "Expected an object");
    for key in strings {
        if let Some(item) = value.get(*key) {
            ensure!(
                item.is_string() && !item.as_str().unwrap().contains('\0'),
                "Expected text for {key}"
            );
        }
    }
    for key in flags {
        if let Some(item) = value.get(*key) {
            ensure!(item.is_boolean(), "Expected a boolean for {key}");
        }
    }
    Ok(())
}
fn unique<'a>(items: &'a [Value], reserved: &[&'a str]) -> Result<HashSet<&'a str>> {
    let mut ids = reserved.iter().copied().collect::<HashSet<_>>();
    for item in items {
        ensure!(
            ids.insert(identifier(required(item, "id")?)?),
            "Duplicate or reserved identifier"
        );
    }
    Ok(ids)
}
const BASIC: &[&str] = &["document", "kind", "status", "_id", "_row"];
pub(super) fn fields(fields: &[Value]) -> Result<()> {
    ensure!(fields.len() <= 64, "A register can have up to 64 fields");
    unique(fields, BASIC)?;
    let mut labels = BASIC.iter().map(|k| k.to_string()).collect::<HashSet<_>>();
    for f in fields {
        properties(f, &["id", "type", "label", "instruction"], &[])?;
        ensure!(
            f["type"] == "link" || f.get("lookup").is_none(),
            "Only linked fields can have a source"
        );
        ensure!(
            f["type"] == "select" || f.get("options").is_none(),
            "Only select fields can have options"
        );
        if f.get("currencyCode").is_some() || f.get("currencyField").is_some() {
            ensure!(
                f["type"] == "currency",
                "Only currency fields support units"
            );
            if let Some(code) = f.get("currencyCode") {
                ensure!(
                    f.get("currencyField").is_none()
                        && code.as_str().is_some_and(super::calculation::valid_code),
                    "Choose one three-letter uppercase currency code or a currency column"
                );
            } else {
                ensure!(
                    fields.iter().any(|other| other["id"] == f["currencyField"]
                        && matches!(other["type"].as_str(), Some("text" | "select" | "link"))),
                    "Choose an existing text, select or linked currency column"
                );
            }
        }
        let label = title(required(f, "label")?)?;
        ensure!(
            labels.insert(label.to_lowercase()),
            "Duplicate or reserved column name {label}"
        );
        ensure!(
            f["instruction"].as_str().unwrap_or("").len() <= 2000,
            "Use shorter field instructions"
        );
        match required(f, "type")? {
            "text" | "number" | "currency" | "date" | "checkbox" => {}
            "select" => {
                let options = strings(f, "options")?;
                let mut seen = HashSet::new();
                ensure!(
                    (1..=100).contains(&options.len()),
                    "Choose between 1 and 100 select options"
                );
                for s in options {
                    ensure!(
                        seen.insert(title(s)?.to_lowercase()),
                        "Duplicate select option"
                    )
                }
            }
            "link" => {
                let lookup = &f["lookup"];
                properties(lookup, &["file", "field", "sheet", "key", "display"], &[])?;
                identifier(required(lookup, "file")?)?;
                let field = required(lookup, "field")?;
                ensure!(
                    field == "document"
                        || fields
                            .iter()
                            .any(|x| x["id"] == field && x["type"] != "link"),
                    "Choose a key column to match"
                );
                required(lookup, "key")?;
                required(lookup, "display")?;
            }
            _ => bail!("Choose text, number, currency, date, checkbox, select or link"),
        }
    }
    Ok(())
}
pub(super) fn view(view: &Value, fields: &[Value]) -> Result<()> {
    properties(view, &["sort", "group", "name", "id"], &["desc"])?;
    let ids = unique(fields, BASIC)?;
    let valid = |s: &str| -> Result<()> {
        ensure!(
            ids.contains(s) && !matches!(s, "_id" | "_row"),
            "Unknown view column {s}"
        );
        Ok(())
    };
    for k in ["sort", "group"] {
        if let Some(s) = view[k].as_str().filter(|s| !s.is_empty()) {
            valid(s)?
        }
    }
    if !view["hidden"].is_null() {
        for item in strings(view, "hidden")? {
            valid(item)?;
            ensure!(item != "document", "Document names stay visible");
        }
    }
    if !view["filters"].is_null() {
        let filters = array(view, "filters")?;
        ensure!(filters.len() <= 20, "Use up to 20 conditions");
        for filter in filters {
            valid(required(filter, "field")?)?;
            let rhs = &filter["value"];
            ensure!(
                rhs.is_null()
                    || rhs.is_boolean()
                    || rhs.is_number()
                    || rhs.as_str().is_some_and(|s| s.len() <= 4096),
                "Use a single short filter value"
            );
            ensure!(
                matches!(required(filter, "op")?, "empty" | "filled" | "unverified")
                    || !rhs.is_null(),
                "Add a value to this filter"
            );
            ensure!(
                matches!(
                    required(filter, "op")?,
                    "is" | "not"
                        | "contains"
                        | "empty"
                        | "filled"
                        | "gt"
                        | "lt"
                        | "gte"
                        | "lte"
                        | "unverified"
                ),
                "Unknown filter operator"
            );
        }
    }
    Ok(())
}
fn validate(home: &Path, layout: &Value, check_installed: bool) -> Result<()> {
    ensure!(
        layout.to_string().len() <= 2 * 1024 * 1024,
        "Keep page and views under 2 MiB"
    );
    let schema = array(layout, "fields")?;
    fields(schema)?;
    let views = array(layout, "views")?;
    let ids = unique(views, &["all", "review", "documents", "overview"])?;
    ensure!(views.len() <= 100, "A project can have up to 100 views");
    for v in views {
        title(required(v, "name")?)?;
        view(v, schema)?
    }
    let blocks = array(layout, "blocks")?;
    unique(blocks, &[])?;
    ensure!(blocks.len() <= 1000, "A page can have up to 1,000 blocks");
    for block in blocks {
        properties(
            block,
            &["id", "file", "type", "text", "view", "group", "value"],
            &["checked"],
        )?;
        match required(block, "type")? {
            "heading" | "text" | "todo" | "summary" => {
                ensure!(
                    block["text"].as_str().is_some_and(|s| s.len() <= 100000),
                    "Use a shorter text block"
                );
            }
            "document" | "record" => {
                identifier(required(block, "file")?)?;
            }
            "savedChart" => {
                identifier(required(block, "chartId")?)?;
            }
            "view" | "chart" => {
                let id = required(block, "view")?;
                ensure!(
                    ids.contains(id) && !matches!(id, "review" | "documents" | "overview"),
                    "Choose an existing table view"
                );
                if block["type"] == "chart" {
                    let group = required(block, "group")?;
                    ensure!(
                        matches!(group, "document" | "kind" | "status")
                            || schema.iter().any(|f| f["id"] == group),
                        "Select a chart category"
                    );
                    if let Some(value) = block["value"].as_str().filter(|s| !s.is_empty()) {
                        ensure!(
                            schema.iter().any(|f| f["id"] == value
                                && matches!(f["type"].as_str(), Some("currency" | "number"))),
                            "Choose a numeric field to sum"
                        );
                    }
                }
            }
            _ => bail!("Unsupported page block"),
        }
    }
    properties(layout, &["languages"], &[])?;
    let raw = layout["languages"].as_str().unwrap_or("eng");
    if check_installed {
        crate::pdf::packs::validate_codes(home, raw)?;
    } else {
        for part in raw
            .split([',', '+'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            ensure!(
                crate::pdf::packs::valid_code(part),
                "Unsupported OCR language '{part}'"
            );
        }
    }
    Ok(())
}
pub(super) fn write(db: &Connection, home: &Path, proj: &Project, layout: &Value) -> Result<()> {
    let check_installed = layout["languages"] != proj.layout["languages"];
    validate(home, layout, check_installed)?;
    // A deleted chart can leave an existing placeholder. It must not prevent
    // editing the rest of the page, but new embeds must belong to this register.
    for block in array(layout, "blocks")?
        .iter()
        .filter(|b| b["type"] == "savedChart")
    {
        let id = required(block, "chartId")?;
        let old = array(&proj.layout, "blocks")?
            .iter()
            .any(|b| b["type"] == "savedChart" && b["id"] == block["id"] && b["chartId"] == id);
        ensure!(old||db.query_row("SELECT EXISTS(SELECT 1 FROM charts WHERE id=? AND status='saved' AND json_extract(body,'$.source.project')=?)",params![id,proj.id],|r|r.get::<_,bool>(0))?,"Choose a saved chart from this project");
    }
    let next = array(layout, "fields")?;
    for old in proj.fields() {
        let new = next
            .iter()
            .find(|f| f["id"] == old["id"])
            .context("Hide a field to keep its evidence and corrections")?;
        ensure!(
            new["type"] == old["type"] && new["options"] == old["options"],
            "A stored field must keep its type and options"
        );
    }
    for f in next
        .iter()
        .filter(|f| f["type"] == "link" && !proj.fields().contains(f))
    {
        records::validate_lookup(db, proj, &f["lookup"])?;
    }
    let rebuild = layout["languages"] != proj.layout["languages"];
    // Page-only edits (including adding a chart) change the layout version but
    // leave the register revision intact. Views, fields and OCR affect its data.
    let affects_data = rebuild || proj.fields() != next || proj.layout["views"] != layout["views"];
    ensure!(db.execute("UPDATE projects SET layout=?,version=version+1,epoch=epoch+?,scan=CASE WHEN ? THEN 2 ELSE scan END WHERE id=? AND version=?",
        params![layout.to_string(),affects_data,rebuild,proj.id,proj.version])?==1,"Conflict: project changed. Reload and try again.");
    if proj.fields() != next {
        let current = load(db, &proj.id)?;
        records::links(db, &current, None, None)?;
        history(
            db,
            &proj.id,
            None,
            None,
            "schema",
            &json!({"before":proj.fields(),"after":next}),
        )?;
    }
    Ok(())
}
pub(super) fn save(store: &Store, p: &Value) -> Result<Value> {
    let id = required(p, "project")?;
    let mut db = store.db()?;
    let tx = db.transaction()?;
    let proj = load(&tx, id)?;
    ensure!(
        p["version"] == proj.version,
        "Conflict: project changed. Reload the project."
    );
    let mut layout = proj.layout.clone();
    for k in ["fields", "blocks", "views", "languages"] {
        if let Some(value) = p.get(k) {
            layout[k] = value.clone();
        }
    }
    if let Some(langs) = p["languages"].as_str() {
        layout["languages"] = json!(crate::pdf::packs::validate_codes(store.home(), langs)?.comma);
    }
    write(&tx, store.home(), &proj, &layout)?;
    tx.commit()?;
    details(&db, id)
}

fn append(home: &Path, layout: &mut Value, kind: &str, change: &Value) -> Result<()> {
    match kind {
        "view" => layout["views"].as_array_mut().unwrap().push(change.clone()),
        "page" => layout["blocks"].as_array_mut().unwrap().extend(
            change
                .as_array()
                .context("Provide a list of page blocks")?
                .iter()
                .cloned(),
        ),
        _ => bail!("Use the extraction preview to start this batch"),
    }
    validate(home, layout, false)
}
pub(super) fn stage(db: &Connection, proj: &Project, kind: &str, data: &Value) -> Result<Value> {
    let plan = uid();
    db.execute(
        "INSERT INTO project_plans (id,project,kind,data,created) VALUES (?,?,?,?,?)",
        params![plan, proj.id, kind, data.to_string(), now()],
    )?;
    touch(db, &proj.id)?;
    Ok(json!({"plan":plan,"kind":kind,"title":data["title"],"project":proj.id,"status":"pending"}))
}
pub(super) fn propose(store: &Store, p: &Value) -> Result<Value> {
    let mut db = store.db()?;
    let tx = db.transaction()?;
    let proj = load(&tx, required(p, "project")?)?;
    proj.check(p)?;
    let (kind, mut change, title) = match required(p, "action")? {
        "createView" => (
            "view",
            p["view"].clone(),
            format!("Create view “{}”", title(required(&p["view"], "name")?)?),
        ),
        "updatePage" => (
            "page",
            p["blocks"].clone(),
            format!("Append {} blocks to overview", array(p, "blocks")?.len()),
        ),
        _ => bail!("Choose a view or page update"),
    };
    ensure!(
        change.to_string().len() <= 100_000,
        "Use a smaller proposal"
    );
    if kind == "view" {
        change["id"] = json!(uid())
    } else {
        ensure!(
            change
                .as_array()
                .is_some_and(|v| !v.is_empty() && v.len() <= 25),
            "Append 1 to 25 blocks at a time"
        );
        for block in change.as_array_mut().unwrap() {
            ensure!(block.is_object(), "Expected a page block");
            ensure!(
                block["type"] != "savedChart",
                "Add saved charts from the local chart library"
            );
            block["id"] = json!(uid());
            if let Some(file) = block["file"].as_str() {
                ensure!(
                    tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM project_files WHERE id=? AND project=?)",
                        params![file, proj.id],
                        |r| r.get::<_, bool>(0)
                    )?,
                    "Reference a document from this project"
                );
            }
        }
    }
    append(store.home(), &mut proj.layout.clone(), kind, &change)?;
    let data = json!({"title":title,"version":proj.version,"change":change,"origin":p["origin"],"provider":p["provider"]});
    let result = stage(&tx, &proj, kind, &data)?;
    tx.commit()?;
    Ok(result)
}
pub(super) fn plan(db: &Connection, proj: &Project, id: &str) -> Result<Value> {
    let (kind, data): (String, String) = db
        .query_row(
            "SELECT kind,data FROM project_plans WHERE id=? AND project=?",
            params![id, proj.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .context("Unknown or already reviewed suggestion")?;
    let mut data = decode(&data)?;
    data["kind"] = json!(kind);
    data["plan"] = json!(id);
    Ok(data)
}
pub(super) fn decide(store: &Store, p: &Value) -> Result<Value> {
    let id = required(p, "project")?;
    let key = required(p, "plan")?;
    let mut db = store.db()?;
    let tx = db.transaction()?;
    let proj = load(&tx, id)?;
    let data = plan(&tx, &proj, key)?;
    ensure!(
        data["kind"] != "workflow",
        "Use workflow review to apply or discard this run"
    );
    let apply = p["allow"]
        .as_bool()
        .context("Accept or decline the suggestion")?;
    if apply {
        let mut layout = proj.layout.clone();
        append(
            store.home(),
            &mut layout,
            required(&data, "kind")?,
            &data["change"],
        )?;
        write(&tx, store.home(), &proj, &layout)?;
    }
    tx.execute(
        "DELETE FROM project_plans WHERE project=? AND id=?",
        params![id, key],
    )?;
    history(
        &tx,
        id,
        None,
        None,
        if apply { "applied" } else { "declined" },
        &json!({"plan":key,"title":data["title"],"change":data["change"]}),
    )?;
    touch(&tx, id)?;
    tx.commit()?;
    details(&db, id)
}
