//! Local, source-free presets. Expand a template once before persisting a job.
//! MCP clients only receive instructions explicitly pasted by the user.
use crate::{
    formats,
    store::{Store, required},
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Template {
    name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    description: String,
    action: String,
    context: String,
    #[serde(default = "enabled")]
    enabled: bool,
    #[serde(default)]
    instructions: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    fields: Vec<String>,
}
fn enabled() -> bool {
    true
}

impl Template {
    fn validate(&mut self) -> Result<()> {
        self.name = self.name.trim().into();
        ensure!(
            !self.name.is_empty() && !self.name.chars().any(char::is_control),
            "Choose a template name"
        );
        let action = self.action.as_str();
        let context = self.context.as_str();
        let ok = match context {
            "table" => matches!(action, "ask" | "compare" | "transform" | "enrich" | "chart"),
            "document" => matches!(
                action,
                "ask" | "compare" | "transform" | "summarize" | "extract"
            ),
            "pdf" => matches!(action, "ask" | "compare" | "summarize" | "extract"),
            "project" => matches!(
                action,
                "ask" | "summary" | "view" | "extract" | "enrich" | "chart"
            ),
            "any" => action == "any",
            _ => false,
        };
        ensure!(ok, "Choose an action available in this context");
        let accepts_fields = action == "enrich" || (context == "project" && action == "extract");
        ensure!(
            accepts_fields || self.fields.is_empty(),
            "This action has no field list"
        );
        ensure!(
            !self.instructions.trim().is_empty() || !self.fields.is_empty(),
            "Enter instructions or fields"
        );
        let mut names = HashSet::new();
        for field in &mut self.fields {
            *field = field.trim().into();
            ensure!(
                !field.is_empty()
                    && !field.contains(',')
                    && !field.chars().any(char::is_control)
                    && names.insert(field.to_lowercase()),
                "Choose distinct, nonempty field names without commas"
            );
        }
        Ok(())
    }
}

fn from_skills(items: &[Value]) -> Result<Vec<Template>> {
    items
        .iter()
        .map(|s| {
            Ok(Template {
                name: required(s, "name")?.into(),
                description: s["description"].as_str().unwrap_or_default().into(),
                instructions: required(s, "instructions")?.into(),
                enabled: s["enabled"] == true,
                context: "any".into(),
                action: "any".into(),
                fields: vec![],
            })
        })
        .collect()
}

pub fn migrate(db: &Connection) -> Result<()> {
    let old: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE name='skills'
             AND NOT EXISTS (SELECT 1 FROM settings WHERE name='templates')",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let Some(old) = old else { return Ok(()) };
    let rows = from_skills(&serde_json::from_str::<Vec<Value>>(&old)?)?;
    db.execute(
        "INSERT INTO settings(name,value) VALUES ('templates',?)",
        [serde_json::to_string(&rows)?],
    )?;
    db.execute("DELETE FROM settings WHERE name='skills'", [])?;
    Ok(())
}

fn read(db: &Connection) -> Result<Value> {
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE name='templates'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok(serde_json::from_str(raw.as_deref().unwrap_or("[]"))?)
}

pub fn all(store: &Store) -> Result<Value> {
    read(&*store.db()?)
}

pub fn save(store: &Store, p: &Value) -> Result<Value> {
    let legacy = p["name"] == "skills";
    let mut rows: Vec<Template> = if legacy {
        from_skills(p["value"].as_array().context("Expected a list of skills")?)?
    } else {
        serde_json::from_value(p["value"].clone()).context("Invalid template. Only name, description, action, context, instructions, fields and enabled are accepted.")?
    };
    let db = store.db()?;
    let current = read(&db)?;
    if let Some(expected) = p.get("previous") {
        ensure!(
            *expected == current,
            "Templates changed. Reopen Templates and try again."
        );
    }
    if legacy {
        rows.extend(
            serde_json::from_value::<Vec<Template>>(current)?
                .into_iter()
                .filter(|t| t.action != "any"),
        );
    }
    let mut names = HashSet::new();
    for row in &mut rows {
        row.validate()?;
        ensure!(names.insert(row.name.clone()), "Use unique template names");
    }
    let normalized = json!(rows);
    db.execute(
        "INSERT OR REPLACE INTO settings(name,value) VALUES('templates',?)",
        [normalized.to_string()],
    )?;
    Ok(normalized)
}

fn find(store: &Store, name: &str) -> Result<Value> {
    let list = all(store)?;
    list.as_array()
        .into_iter()
        .flatten()
        .find(|v| v["name"] == name)
        .cloned()
        .context("Unknown template")
}

pub fn manage(store: &Store, p: &Value) -> Result<Value> {
    match required(p, "action")? {
        "all" => all(store),
        "show" => find(store, required(p, "name")?),
        "list" => {
            let mut list = all(store)?;
            for item in list.as_array_mut().context("Invalid templates")? {
                if let Some(o) = item.as_object_mut() {
                    o.remove("instructions");
                }
            }
            Ok(list)
        }
        "legacy" => Ok(json!(legacy_instructions(store, required(p, "name")?)?)),
        _ => bail!("Unknown template operation"),
    }
}

// Older CLI invocations can still resolve their four aliases. They are never
// registered as templates or choices in the desktop UI.
fn legacy_instructions(store: &Store, name: &str) -> Result<String> {
    Ok(match name {
        "Data analyst" => {
            "Inspect the schema. Verify calculations with the available read-only tools as needed, explain assumptions, and cite the supporting source rows.".into()
        }
        "Quality audit" => {
            "Check duplicates, missing fields, unusual values and inconsistent formatting. Report counts and examples with their source rows before proposing fixes.".into()
        }
        "Chart builder" => {
            "Recommend a chart type and columns using the evidence. Describe how to open Create chart in Rowbin. Do not invent data or return a chart payload.".into()
        }
        "Suggest fields" => {
            "Recommend additional useful enrichment fields based on the current data. Describe each field, its type, and what evidence would be needed.".into()
        }
        _ => {
            let item = find(store, name)?;
            ensure!(
                item["action"] == "any" && item["enabled"] == true,
                "Choose an enabled legacy skill or use --template"
            );
            required(&item, "instructions")?.into()
        }
    })
}

fn context(p: &Value) -> Result<&'static str> {
    if p["mode"].as_str().is_some_and(|m| m.starts_with("project")) {
        return Ok("project");
    }
    let file = p["sources"][0]["path"]
        .as_str()
        .or_else(|| p["path"].as_str())
        .context("Choose a file for this template")?;
    Ok(match formats::kind(Path::new(file))? {
        "xlsx" | "csv" => "table",
        "pdf" => "pdf",
        _ => "document",
    })
}

pub fn bind(store: &Store, p: &mut Value, resume: bool) -> Result<()> {
    let legacy = p["skill"].as_str().filter(|s| !s.is_empty());
    let template = p["template"].as_str();
    let remote = p["origin"].is_string() || p["share"].is_string() || p["projectGrant"].is_string();
    ensure!(
        !remote || (legacy.is_none() && template.is_none() && p["skillInstructions"].is_null()),
        "Templates are private. Use Copy task in Rowbin."
    );
    if let Some(name) = legacy {
        ensure!(template.is_none(), "Choose either --skill or --template");
        if !resume || p["skillInstructions"].is_null() {
            p["skillInstructions"] = json!(legacy_instructions(store, name)?);
        }
        return Ok(());
    }
    let Some(name) = template else { return Ok(()) };
    if resume {
        return Ok(());
    }
    let item = find(store, name)?;
    ensure!(item["enabled"] == true, "This template is disabled");
    let mode = required(p, "mode")?;
    let action = match item["action"].as_str() {
        Some("any") => match mode {
            "ask" | "projectChat" => "ask",
            "projectExtract" => "extract",
            "enrich" | "projectEnrich" => "enrich",
            _ => bail!("Unsupported template action"),
        },
        _ => {
            ensure!(
                item["context"] == context(p)?,
                "Template requires a different document context"
            );
            required(&item, "action")?
        }
    };
    ensure!(
        match mode {
            "ask" => matches!(
                action,
                "ask" | "summarize" | "compare" | "transform" | "extract"
            ),
            "projectChat" => matches!(action, "ask" | "summary" | "view"),
            "enrich" | "projectEnrich" => action == "enrich",
            "projectExtract" => action == "extract",
            _ => false,
        },
        "Template does not match this command"
    );
    ensure!(
        action != "compare" || p["sources"].as_array().is_some_and(|a| a.len() >= 2),
        "Select at least two files for comparison"
    );
    if mode == "enrich" {
        p["preview"] = json!(true);
    }
    p["intent"] = json!(action);
    let prompt = [item["instructions"].as_str(), p["prompt"].as_str()]
        .into_iter()
        .flatten()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    p["prompt"] = json!(prompt);
    if (p["fields"].is_null() || p["fields"].as_array().is_some_and(Vec::is_empty))
        && item["fields"].is_array()
    {
        p["fields"] = item["fields"].clone();
    }
    Ok(())
}
