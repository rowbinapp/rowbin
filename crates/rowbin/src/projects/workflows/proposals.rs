//! Both agent paths produce the same evidence-backed values. Only this
//! module can put agent output into a pending workflow.
use super::*;
use crate::{jobs::Job, providers::Provider};

fn propose(
    db: &Connection,
    proj: &Project,
    snap: &Snapshot,
    p: &Value,
    values: &mut Value,
) -> Result<()> {
    let entries = array(p, "entries")?;
    ensure!(
        entries.len() <= 500 && (!entries.is_empty() || snap.requests == 0),
        "Submit 1 to 500 evidence-backed values"
    );
    for entry in entries {
        let id = required(entry, "file")?;
        let key = required(entry, "field")?;
        let file = snap
            .files
            .iter()
            .find(|f| f["id"] == id && f["revision"] == entry["revision"])
            .context("Document is outside this preview or changed")?;
        ensure!(
            array(file, "fields")?.iter().any(|k| k == key),
            "Field is outside this preview or already reviewed"
        );
        ensure!(
            values[id][key].is_null(),
            "A suggestion for this field is already pending"
        );
        let part = entry["part"]
            .as_i64()
            .filter(|n| *n > 0)
            .context("Cite an indexed passage")?;
        let sheet = entry["sheet"].as_str().unwrap_or_default();
        let source:String=db.query_row(
            "SELECT json_object('part',part,'sheet',sheet,'text',substr(body,1,200000),'location',location,
             'method',method,'confidence',confidence,'cells',json(cells)) FROM passages WHERE file=? AND sheet=? AND part=?",
            params![id,sheet,part],|r|r.get(0)).optional()?.context("Unknown passage")?;
        let mut candidate = extraction::verify(
            records::get_field(proj, key)?,
            entry,
            &[decode(&source)?],
            file,
        );
        ensure!(
            candidate["state"] == "verified",
            "The cited passage and quote do not verify {key}"
        );
        candidate["client"] = p["client"].clone();
        values[id][key] = candidate;
    }
    Ok(())
}

pub(super) fn stage(
    db: &Connection,
    proj: &Project,
    wf: &Workflow,
    snap: &Snapshot,
    p: &Value,
    output: Option<Value>,
) -> Result<Value> {
    snap.validate(db, proj, wf, p)?;
    let from_agent = p["action"] == "workflow_propose";
    if let Some(id) = wf.pending(db, proj)? {
        let mut plan = page::plan(db, proj, &id)?;
        ensure!(
            from_agent
                && p["share"].is_string()
                && p["share"] == plan["share"]
                && p["shareVersion"] == plan["shareVersion"]
                && p["run"] == id
                && p["version"] == plan["version"]
                && plan["edited"] != true
                && p["preview"] == plan["preview"],
            "A review is already pending. Open it before starting another run."
        );
        propose(db, proj, snap, p, &mut plan["values"])?;
        review::update(db, proj, &mut plan)?;
        return Ok(json!({"run":id,"version":plan["version"],"status":"pending"}));
    }
    ensure!(p["run"].is_null(), "This review is no longer pending");
    if snap.files.is_empty() {
        ensure!(!from_agent, "There are no new values to propose");
        let result = json!({"status":"unchanged","counts":snap.counts,"requests":0});
        wf.record(db, proj, result.clone())?;
        return Ok(result);
    }
    let mut values = output.unwrap_or_else(|| json!({}));
    if from_agent {
        ensure!(
            p["share"].is_string(),
            "Use a shared project connection to submit proposals"
        );
        propose(db, proj, snap, p, &mut values)?;
    }
    let data = json!({"title":wf.definition.name,"workflow":wf.id,"workflowVersion":wf.version,"version":1,
        "preview":snap.token,"files":snap.files,"retrySkipped":snap.retry,"values":values,"decisions":{},
        "client":p["client"],"share":p["share"],"shareVersion":p["shareVersion"]});
    let plan = page::stage(db, proj, "workflow", &data)?;
    let result =
        json!({"run":plan["plan"],"version":1,"status":"pending","documents":snap.files.len()});
    wf.record(db, proj, result.clone())?;
    Ok(result)
}

fn inspect(store: &Store, proj: &Project, p: &Value) -> Result<(Workflow, Snapshot)> {
    let rows = records::unfiltered(store, proj, &Value::Null)?;
    let db = store.db()?;
    check_snapshot(&db, proj)?;
    let wf = Workflow::get(&db, proj, required(p, "workflow")?)?;
    ensure!(
        wf.pending(&db, proj)?.is_none(),
        "This workflow already has a pending review"
    );
    let snap = Snapshot::build(&db, proj, &wf, rows, p["retrySkipped"] == true)?;
    snap.validate(&db, proj, &wf, p)?;
    Ok((wf, snap))
}

pub(in crate::projects) fn bind(store: &Store, proj: &Project, p: &mut Value) -> Result<()> {
    ensure!(
        p["origin"].is_null() && p["projectGrant"].is_null() && p["share"].is_null(),
        "Only a local user can send workflow inputs to a provider"
    );
    let (wf, snap) = inspect(store, proj, p)?;
    p["workflowVersion"] = json!(wf.version);
    p["action"] = json!("workflow_run");
    p["files"] = json!(
        snap.files
            .iter()
            .filter(|f| !f["fields"].as_array().unwrap().is_empty())
            .collect::<Vec<_>>()
    );
    p["fields"] = json!(
        proj.fields()
            .iter()
            .filter(|field| snap
                .files
                .iter()
                .any(|f| f["fields"].as_array().unwrap().contains(&field["id"])))
            .collect::<Vec<_>>()
    );
    p["prompt"] = json!(wf.definition.prompt);
    p["workflowName"] = json!(wf.definition.name);
    p["enrich"] = json!(false);
    Ok(())
}

pub(in crate::projects) async fn extract(job: &Job) -> Result<Value> {
    let p = &job.request;
    let proj = project(job.db(), p)?;
    let files = array(p, "files")?;
    let saved = (0..files.len())
        .map(|i| extraction::checkpoint(job, i as i64))
        .collect::<Result<Vec<_>>>()?;
    let remaining = files
        .iter()
        .zip(&saved)
        .filter(|(_, prior)| prior.is_none())
        .map(|(file, _)| file)
        .collect::<Vec<_>>();
    if !remaining.is_empty() {
        let mut approval = extraction::approval(&proj, p, true)?;
        approval["kind"] = json!("Run workflow");
        approval["name"] = json!(format!("{} · {}", required(p, "workflowName")?, proj.name));
        approval["fields"].as_array_mut().unwrap().retain(|field| {
            remaining
                .iter()
                .any(|file| file["fields"].as_array().unwrap().contains(&field["id"]))
        });
        approval["requests"] = json!(remaining.len());
        approval["documents"] = json!(remaining.len());
        approval["files"] = json!(
            remaining
                .iter()
                .take(12)
                .map(|f| &f["name"])
                .collect::<Vec<_>>()
        );
        approval["description"] = json!(
            "Send bounded document excerpts to the provider. Review the suggested values together before updating the register."
        );
        job.confirm(approval).await?;
        let checking = job.clone();
        tokio::task::spawn_blocking(move || {
            let current = project(checking.db(), &checking.request)?;
            inspect(checking.db(), &current, &checking.request).map(|_| ())
        })
        .await??;
    }
    let mut values = json!({});
    let mut provider = None;
    let mut restored = 0;
    for (i, (file, prior)) in files.iter().zip(saved).enumerate() {
        ensure!(!job.cancel.is_cancelled(), "Cancelled");
        let current = project(job.db(), p)?;
        let id = required(file, "id")?;
        index::current(job.db(), &current, id, required(file, "revision")?)?;
        {
            let db = job.db().db()?;
            let wf = Workflow::get(&db, &current, required(p, "workflow")?)?;
            ensure!(
                wf.compatible(&current)
                    && p["workflowVersion"] == wf.version
                    && wf.pending(&db, &current)?.is_none(),
                "Workflow changed. Preview again."
            );
        }
        let step = i as i64;
        let result = if let Some(prior) = prior {
            restored += 1;
            prior
        } else {
            if provider.is_none() {
                provider = Some(Provider::for_job(job).await?);
            }
            let fields = strings(file, "fields")?
                .iter()
                .map(|k| records::get_field(&current, k).cloned())
                .collect::<Result<Vec<_>>>()?;
            let res =
                extraction::extract(job, provider.as_ref().unwrap(), &current, file, &fields, p)
                    .await?;
            extraction::save(&*job.db().db()?, job, step, &res)?;
            res
        };
        ensure!(
            result["revision"] == file["revision"] && result["file"] == file["id"],
            "Document changed. Preview again."
        );
        values[id] = result["values"].clone();
        job.event(json!({"type":"progress","unit":"document","current":i+1,"total":files.len(),"name":file["name"]}))?;
    }
    let finishing = job.clone();
    tokio::task::spawn_blocking(move || finish(&finishing, values, restored)).await?
}

fn finish(job: &Job, values: Value, restored: usize) -> Result<Value> {
    let p = &job.request;
    let proj = project(job.db(), p)?;
    let (wf, snap) = inspect(job.db(), &proj, p)?;
    let mut db = job.db().db()?;
    let tx = db.transaction()?;
    check_snapshot(&tx, &proj)?;
    ensure!(!job.cancel.is_cancelled(), "Cancelled");
    let mut out = stage(&tx, &proj, &wf, &snap, p, Some(values))?;
    tx.commit()?;
    out["plan"] = out["run"].clone();
    out["project"] = json!(proj.id);
    out["answer"] = if out["status"] == "unchanged" {
        json!("No changes to review. No model calls were made.")
    } else {
        json!("Review workflow suggestions together in the project inbox.")
    };
    out["resumed"] = json!(restored);
    Ok(out)
}
