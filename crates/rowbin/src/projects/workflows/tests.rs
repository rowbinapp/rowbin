use super::*;
use std::fs;

fn row<'a>(records: &'a Value, name: &str) -> &'a Value {
    records["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["name"] == name)
        .unwrap()
}

#[test]
fn invoices_preserve_corrections_and_apply_together() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("invoices");
    fs::create_dir(&root)?;
    let examples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../desktop/examples/Invoices");
    for entry in fs::read_dir(examples)? {
        let entry = entry?;
        fs::copy(entry.path(), root.join(entry.file_name()))?;
    }
    let store = Store::start(dir.path())?;
    let index = Indexer::default();
    let project = create(
        &store,
        &json!({"name":"Expenses","roots":[root.canonicalize()?],"starter":"invoices"}),
    )?;
    let rpc = |mut p: Value| {
        p["project"] = project["id"].clone();
        super::super::dispatch(&store, &index, &p)
    };
    index.next(&store)?;
    let files = rpc(json!({"action":"records"}))?;
    let sheet = row(&files, "Teams.csv");
    let mut fields = project["layout"]["fields"].clone();
    fields
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"team","label":"Team","type":"link","lookup":{
        "field":"document","key":"Document","file":sheet["id"],"sheet":"","display":"Team"}}));
    rpc(
        json!({"action":"layout","fields":fields,"version":project["version"],"views":[{"id":"assigned","name":"By team","filters":[{"field":"team","op":"filled"}]}]}),
    )?;
    let mut entries = vec![];
    for (name, amount) in [
        ("Cedar.txt", 225),
        ("Harbor.md", 375),
        ("Linden.txt", 525),
        ("Willow.md", 675),
    ] {
        let r = row(&files, name);
        for (key, value) in [("total", json!(amount)), ("currency", json!("USD"))] {
            records::propose(
                &*store.db()?,
                required(r, "id")?,
                key,
                &json!({"revision":r["revision"],"value":value,"run":"original","state":"verified"}),
            )?;
        }
        entries.push(json!({"file":r["id"],"revision":r["revision"]}));
    }
    let epoch = rpc(json!({"action":"info"}))?["epoch"].clone();
    rpc(json!({"action":"review","decision":"accept","epoch":epoch,"entries":entries}))?;
    let linden = row(&files, "Linden.txt");
    rpc(
        json!({"action":"manual","file":linden["id"],"revision":linden["revision"],"field":"team","value":"Research"}),
    )?;

    let saved = rpc(
        json!({"action":"workflow_save","definition":{"name":"Monthly invoices","fields":["total","currency","team"],"view":"assigned"}}),
    )?;
    let workflow = &saved["id"];
    let preview = || rpc(json!({"action":"workflow_preview","workflow":workflow}));
    assert_eq!(preview()?["counts"]["unchanged"], 4);
    let harbor = root.join("Harbor.md");
    fs::write(
        &harbor,
        fs::read_to_string(&harbor)?.replace("375.00", "425.00"),
    )?;
    fs::write(root.join("Juniper.txt"), "Juniper Press, USD 190")?;
    rpc(json!({"action":"index"}))?;
    index.next(&store)?;
    let changed = preview()?;
    assert_eq!(changed["counts"]["new"], 1);
    assert_eq!(changed["counts"]["changed"], 1);
    assert_eq!(changed["counts"]["unchanged"], 3);
    let batch =
        rpc(json!({"action":"workflow_run","workflow":workflow,"preview":changed["preview"]}))?;
    let run = &batch["run"];
    let current = rpc(json!({"action":"records"}))?;
    let juniper = &row(&current, "Juniper.txt")["id"];
    let edited = rpc(
        json!({"action":"workflow_review","run":run,"version":1,"changes":[
            {"file":row(&current,"Harbor.md")["id"],"values":{"total":425,"currency":"USD"}},
            {"file":juniper,"values":{"total":190,"currency":"USD"}}
        ]}),
    )?;
    assert_eq!(edited["unresolved"], 1);
    let apply = |version: &Value| {
        rpc(json!({"action":"workflow_apply","run":run,"version":version,"confirm":true}))
    };
    assert!(apply(&edited["version"]).is_err());
    assert!(
        row(&rpc(json!({"action":"records"}))?, "Harbor.md")["cells"]["total"]["value"].is_null()
    );
    let ready = rpc(
        json!({"action":"workflow_review","run":run,"version":edited["version"],"changes":[{"file":juniper,"values":{"team":"Marketing"}}]}),
    )?;
    assert_eq!(ready["previous"]["total"]["USD"], 1800.0);
    assert_eq!(ready["projected"]["total"]["USD"], 2040.0);
    assert!(apply(&edited["version"]).is_err());
    assert_eq!(apply(&ready["version"])?["applied"], 2);
    assert!(apply(&ready["version"]).is_err());
    let result = rpc(json!({"action":"records","view":"assigned","summaries":true}))?;
    assert_eq!(
        row(&result, "Linden.txt")["cells"]["team"]["value"],
        "Research"
    );
    assert_eq!(
        row(&result, "Juniper.txt")["cells"]["team"]["value"],
        "Marketing"
    );
    assert_eq!(preview()?["counts"]["unchanged"], 5);
    assert_eq!(preview()?["files"], json!([]));
    let teams = root.join("Teams.csv");
    fs::write(
        &teams,
        fs::read_to_string(&teams)?.replace("Cedar.txt,Operations", "Cedar.txt,Sales"),
    )?;
    rpc(json!({"action":"index"}))?;
    index.next(&store)?;
    let lookup = preview()?;
    assert_eq!(lookup["counts"]["matched"], 1, "{lookup}");
    assert_eq!(lookup["files"][0]["name"], "Cedar.txt");
    assert_eq!(lookup["requests"], 0);
    let staged =
        rpc(json!({"action":"workflow_run","workflow":workflow,"preview":lookup["preview"]}))?;
    let review = rpc(json!({"action":"workflow_review","run":staged["run"]}))?;
    assert_eq!(review["unresolved"], 0);
    rpc(json!({"action":"workflow_apply","run":staged["run"],"version":1,"confirm":true}))?;
    assert_eq!(
        row(&rpc(json!({"action":"records"}))?, "Cedar.txt")["cells"]["team"]["value"],
        "Sales"
    );
    assert_eq!(preview()?["files"], json!([]));
    Ok(())
}
