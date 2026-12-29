use super::*;
use std::fs;

#[test]
fn search_scope_and_revision() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("data");
    fs::create_dir_all(root.join("skip"))?;
    let root = root.canonicalize()?;
    fs::write(root.join("skip/discard.md"), "Hidden")?;
    fs::write(
        root.join("document.md"),
        "Intro\n# Travel\nCafé overnight lime",
    )?;
    fs::write(
        root.join("prices.csv"),
        "item,price,region\nlime,3,Montreal\nМёд,42,Québec",
    )?;
    fs::write(root.join(".private.txt"), "Hidden")?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(root.join("document.md"), root.join("linked.md"))?;
    let store = Store::start(dir.path())?;
    let index = Indexer::default();
    let out = create(
        &store,
        &json!({"roots":[root],"ignored":["skip"],"name":"Road trip"}),
    )?;
    let proj = &out["id"];
    let rpc = |mut p: Value| {
        p["project"] = proj.clone();
        dispatch(&store, &index, &p)
    };
    assert!(index.next(&store)?);
    let status = rpc(json!({"action":"info"}))?;
    assert_eq!(status["files"], 2, "{status}");
    let hits = rpc(json!({"action":"search","query":"cafe + over"}))?;
    for (term, expected) in [
        ("Montreal", "C2"),
        ("Québ", "C3"),
        ("42", "B3"),
        ("Мёд", "A3"),
        ("\"region\"", "C1"),
    ] {
        let data = rpc(json!({"action":"search","query":term}))?;
        assert_eq!(data["items"][0]["cell"], expected, "{data}");
    }
    assert_eq!(
        rpc(json!({"action":"search","query":"-*"}))?["items"],
        json!([])
    );
    let hit = &hits["items"][0];
    assert_eq!(hit["part"], 3, "{hits}");
    let file = &hit["file"];
    let revision = &hit["revision"];
    assert_eq!(
        rpc(json!({"action":"passage","file":file,"revision":revision,"part":3}))?["body"],
        "Café overnight lime"
    );
    assert_eq!(
        rpc(json!({"action":"search","query":"lime","kind":"csv"}))?["items"][0]["part"],
        2
    );
    assert!(
        rpc(json!({"action":"search","query":"lime","origin":root,"projectGrant":"foreign"}))
            .is_err()
    );
    assert!(
        rpc(
            json!({"action":"search","query":"lime","origin":root.join("skip"),"projectGrant":proj})
        )
        .is_err()
    );
    assert!(
        rpc(json!({"action":"remove","confirm":true,"origin":root,"projectGrant":proj})).is_err()
    );
    assert_eq!(
        rpc(json!({"action":"search","query":"lime","origin":root,"projectGrant":proj}))?["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    fs::rename(root.join("document.md"), root.join("updated.md"))?;
    rpc(json!({"action":"index"}))?;
    index.next(&store)?;
    let renamed = rpc(json!({"action":"search","query":"overnight"}))?;
    assert_eq!(renamed["items"][0]["file"], *file);
    assert_eq!(renamed["items"][0]["name"], "updated.md");
    fs::write(root.join("updated.md"), "Different")?;
    assert_eq!(
        rpc(json!({"action":"search","query":"overnight"}))?["items"],
        json!([])
    );
    rpc(json!({"action":"index"}))?;
    index.next(&store)?;
    assert_eq!(
        rpc(json!({"action":"search","query":"different"}))?["items"][0]["part"],
        1
    );
    fs::remove_file(root.join("updated.md"))?;
    rpc(json!({"action":"index"}))?;
    index.next(&store)?;
    assert_eq!(
        rpc(json!({"action":"records","file":file}))?["items"][0]["status"],
        "missing"
    );
    assert_eq!(
        rpc(json!({"action":"search","query":"different"}))?["items"],
        json!([])
    );
    rpc(json!({"action":"remove","confirm":true}))?;
    assert!(root.join("prices.csv").is_file());
    assert_eq!(
        store.db()?.query_row(
            "SELECT count(*) FROM passage_fts WHERE passage_fts MATCH 'lime'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        0
    );
    Ok(())
}

#[test]
fn record_review_links_and_exports() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("registry");
    fs::create_dir(&root)?;
    let root = root.canonicalize()?;
    let reference = root.join("contacts.csv");
    fs::write(&reference, "Code,Company\nA,Acme\nB,Beryl\nB,Bryce")?;
    fs::write(root.join("deal.txt"), "Invoice A")?;
    let store = Store::start(dir.path())?;
    let index = Indexer::default();
    let proj = create(&store, &json!({"roots":[root],"name":"Register"}))?["id"].clone();
    let rpc = |mut p: Value| {
        p["project"] = proj.clone();
        dispatch(&store, &index, &p)
    };
    index.next(&store)?;
    let documents = rpc(json!({"action":"records"}))?["items"].clone();
    let sheet = &documents[0];
    let deal = &documents[1];
    let file = &deal["id"];
    let rev = &deal["revision"];
    let fields = json!([
       {"id":"code","type":"text","label":"Account"},
       {"id":"cash","type":"currency","label":"Amount"},
       {"id":"company","type":"link","label":"Company","lookup":{"field":"code","file":sheet["id"],"key":"Code","display":"Company"}}
    ]);
    let view = json!({"id":"filtered","name":"Deals","sort":"cash","desc":true,"group":"kind","hidden":["kind"],"filters":[{"field":"cash","op":"gt","value":"10"}]});
    rpc(json!({"action":"layout","version":1,"fields":fields,"views":[view]}))?;
    assert!(rpc(json!({"action":"layout","version":1,"fields":fields})).is_err());
    let update = |field: &str, v: &str| {
        rpc(json!({"action":"manual","revision":rev,"file":file,"field":field,"value":v}))
    };
    let details = || rpc(json!({"action":"records","file":file})).map(|v| v["items"][0].clone());
    update("cash", "35.23")?;
    assert!(update("cash", "oops").is_err());
    update("code", "B")?;
    let pending = details()?;
    let link = &pending["cells"]["company"];
    assert_eq!(link["proposed"]["state"], "ambiguous", "{pending}");
    let approve = |run: &Value| {
        rpc(
            json!({"action":"review","decision":"accept","entries":[{"file":file,"revision":rev,"field":"company","run":run}]}),
        )
    };
    assert_eq!(approve(&link["proposed"]["run"])?["unverified"], 1);
    update("code", "Z")?;
    assert_eq!(
        details()?["cells"]["company"]["proposed"]["state"],
        "missing"
    );
    update("code", "A")?;
    let next = details()?;
    assert!(approve(&link["proposed"]["run"]).is_err());
    assert_eq!(
        next["cells"]["company"]["proposed"]["evidence"]["cell"],
        "B2"
    );
    let query = || {
        rpc(json!({"action":"query","sql":"SELECT Company,Amount FROM data WHERE Account = 'A'"}))
    };
    assert_eq!(query()?["rows"], json!([[null, 35.23]]));
    approve(&next["cells"]["company"]["proposed"]["run"])?;
    assert_eq!(query()?["rows"], json!([["Acme", 35.23]]));
    assert!(rpc(json!({"action":"query","sql":"SELECT * FROM projects"})).is_err());
    assert!(rpc(json!({"action":"query","sql":"DELETE FROM data"})).is_err());
    assert_eq!(
        rpc(json!({"action":"records","view":"filtered"}))?["total"],
        1
    );
    for ext in ["csv", "xlsx"] {
        let dest = dir.path().join(format!("out.{ext}"));
        let export = || rpc(json!({"action":"export","view":"filtered","destination":dest}));
        assert_eq!(export()?["rows"], 1);
        assert!(export().is_err());
        let rows = crate::formats::table::read(ext, &fs::read(&dest)?, &Value::Null)?.rows;
        assert_eq!(
            rows[0],
            ["document", "status", "Account", "Amount", "Company"]
        );
        assert_eq!(rows[1][4], "Acme");
    }
    let refresh = || -> Result<()> {
        rpc(json!({"action":"index"}))?;
        assert!(index.next(&store)?);
        Ok(())
    };
    let scoped = || {
        rpc(json!({"action":"records","file":file,"origin":root,"projectGrant":proj}))
            .map(|r| r["items"][0]["cells"]["company"].clone())
    };
    assert_eq!(scoped()?["accepted"]["evidence"]["cell"], "B2");
    assert!(rpc(json!({"action":"records","view":false})).is_err());
    fs::write(&reference, "Code,Company\nA,Acme\nB,Beryl updated")?;
    // Even a single record must respect upstream revision changes before
    // the periodic scan runs.
    assert_eq!(details()?["cells"]["company"]["value"], Value::Null);
    assert!(scoped()?["accepted"].is_null());
    assert_eq!(query()?["rows"], json!([[null, 35.23]]));
    refresh()?;
    let same = details()?;
    assert_eq!(same["cells"]["company"]["proposed"], Value::Null);
    assert_eq!(same["cells"]["company"]["value"], "Acme");
    assert_ne!(
        same["cells"]["company"]["accepted"]["evidence"]["revision"],
        sheet["revision"]
    );
    fs::write(&reference, "Code,Company\nA,Adobe\nB,Beryl")?;
    rpc(json!({"action":"index"}))?;
    index.next(&store)?;
    let changed = details()?;
    assert_eq!(changed["cells"]["company"]["accepted"]["value"], "Acme");
    assert_eq!(changed["cells"]["company"]["proposed"]["value"], "Adobe");
    assert!(scoped()?["accepted"].is_null());
    assert_eq!(scoped()?["proposed"]["value"], "Adobe");
    assert_eq!(query()?["rows"], json!([[null, 35.23]]));
    fs::write(&reference, "Code,Company\nA,Adobe\nB,Other")?;
    assert!(scoped()?["proposed"].is_null());
    assert!(approve(&changed["cells"]["company"]["proposed"]["run"]).is_err());
    refresh()?;
    let latest = details()?;
    rpc(
        json!({"action":"review","decision":"reject","entries":[{"file":file,"revision":rev,"field":"company","run":latest["cells"]["company"]["proposed"]["run"]}]}),
    )?;
    assert_eq!(details()?["status"], "ready");
    fs::write(&reference, "Code,Company\nA,Adobe\nB,Other still")?;
    refresh()?;
    assert_eq!(details()?["cells"]["company"]["proposed"], Value::Null);
    assert_eq!(query()?["rows"], json!([[null, 35.23]]));
    fs::write(&reference, "Code,Company\nA,Apex Ltd\nB,Other still")?;
    refresh()?;
    rpc(
        json!({"action":"manual","revision":rev,"file":file,"field":"company","before":null,"value":"Manual choice"}),
    )?;
    fs::write(&reference, "Code,Company\nA,Apex")?;
    rpc(json!({"action":"index"}))?;
    index.next(&store)?;
    let current = details()?;
    approve(&current["cells"]["company"]["proposed"]["run"])?;
    assert_eq!(query()?["rows"][0][0], "Manual choice");
    rpc(json!({"action":"manual","revision":rev,"file":file,"field":"company","reset":true}))?;
    assert_eq!(query()?["rows"][0][0], "Apex");
    let change =
        rpc(json!({"action":"updatePage","blocks":[{"type":"heading","text":"Recent changes"}]}))?;
    assert_eq!(
        rpc(json!({"action":"get"}))?["layout"]["blocks"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    rpc(json!({"action":"decide","plan":change["plan"],"allow":true}))?;
    assert_eq!(
        rpc(json!({"action":"get"}))?["layout"]["blocks"][2]["text"],
        "Recent changes"
    );
    Ok(())
}

#[test]
fn layout_and_suggestion_validation() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::start(dir.path())?;
    let proj = create(&store, &json!({"roots":[dir.path()],"name":"Inbox"}))?;
    for layout in [
        json!({"action":"layout","fields":[{"label":"Bad","id":"bug","type":"text","instruction":[] }]}),
        json!({"action":"layout","fields":[{"label":"Bad","id":"bug","type":"text","lookup":{"file":"unrelated"}}]}),
        json!({"action":"createView","view":{"name":"Bad","desc":"true"}}),
        json!({"action":"createView","view":{"name":"Bad","sort":["document"]}}),
        json!({"action":"createView","view":{"name":"Bad","filters":[{"op":"is","field":"kind","value":{}}]}}),
        json!({"action":"updatePage","blocks":[{"type":"todo","text":"Hello","checked":1}]}),
        json!({"action":"updatePage","blocks":[{"type":"record","file":"foreign-document"}]}),
        json!({"action":"updatePage","blocks":[{"type":"summary","text":{"nested":"text"}}]}),
        json!({"action":"updatePage","blocks":[{"type":"chart","group":"kind","view":"all","value":["amount"]}]}),
    ] {
        let mut p = layout;
        p["project"] = proj["id"].clone();
        p["version"] = proj["version"].clone();
        assert!(dispatch(&store, &Indexer::default(), &p).is_err(), "{p}");
    }
    let current = details(&*store.db()?, required(&proj, "id")?)?;
    assert_eq!(current["pending"], json!([]));
    assert_eq!(current["layout"], proj["layout"]);
    Ok(())
}

#[test]
fn schema_two_migration_is_atomic() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let file = dir.path().canonicalize()?.join("draft.md");
    fs::write(&file, b"original")?;
    let path = dir.path().join("workspace.sqlite3");
    {
        let db = Connection::open(&path)?;
        crate::versions::migrate(&db)?;
        let pinned = crate::versions::record(&db, &file, b"local", "manual", "Saved")?;
        db.execute_batch("PRAGMA user_version=2;
            CREATE TABLE drafts(path TEXT PRIMARY KEY,base TEXT NOT NULL,content BLOB NOT NULL,updated INTEGER NOT NULL);
            CREATE TABLE jobs(id TEXT PRIMARY KEY,thread TEXT NOT NULL,request TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,result TEXT);
            INSERT INTO jobs VALUES('job','thread','{}','running',1,NULL);
            CREATE TABLE settings(name TEXT PRIMARY KEY,value TEXT NOT NULL);
            INSERT INTO settings VALUES('defaultProvider','\"demo\"');
            CREATE TABLE passages(blocker TEXT);")?;
        crate::versions::activate(&db, &file, &pinned, &crate::store::hash(b"original"))?;
        db.execute(
            "INSERT INTO drafts VALUES(?,?,?,1)",
            params![
                file.to_string_lossy(),
                crate::store::hash(b"local"),
                b"unsaved"
            ],
        )?;
    }
    // Simulate a schema conflict after the job update and version bump.
    assert!(Store::start(dir.path()).is_err());
    {
        let db = Connection::open(&path)?;
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))?,
            2
        );
        assert_eq!(
            db.query_row("SELECT status FROM jobs", [], |r| r.get::<_, String>(0))?,
            "running"
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM sqlite_schema WHERE name='projects'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            0
        );
        db.execute_batch("DROP TABLE passages")?;
    }
    let store = Store::start(dir.path())?;
    assert_eq!(store.setting("defaultProvider")?, "demo");
    let snapshot = store.snapshot(&file)?;
    assert!(snapshot.dirty && snapshot.local.is_some());
    assert_eq!(snapshot.bytes, b"unsaved");
    let db = store.db()?;
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))?,
        crate::versions::SCHEMA
    );
    assert_eq!(
        db.query_row("SELECT status FROM jobs", [], |r| r.get::<_, String>(0))?,
        "interrupted"
    );
    assert_eq!(
        db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))?,
        "ok"
    );
    assert_eq!(list(&db)?, json!([]));
    Ok(())
}

#[test]
fn unresolved_drafts_are_never_indexed_and_reviewing_a_change_retires_only_stale_data() -> Result<()>
{
    let dir = tempfile::tempdir()?;
    let folder = dir.path().join("origin");
    fs::create_dir(&folder)?;
    let file = folder.canonicalize()?.join("client.txt");
    fs::write(&file, "Vendor Cedar\n")?;
    let store = Store::start(dir.path())?;
    let index = Indexer::default();
    let proj = create(&store, &json!({"roots":[folder],"name":"Ledger"}))?["id"].clone();
    let rpc = |mut p: Value| {
        p["project"] = proj.clone();
        dispatch(&store, &index, &p)
    };
    let scan = || -> Result<()> {
        rpc(json!({"action":"index"}))?;
        assert!(index.next(&store)?);
        Ok(())
    };
    scan()?;
    let row = || -> Result<Value> { Ok(rpc(json!({"action":"records"}))?["items"][0].clone()) };
    let prior = row()?;
    let rev = required(&prior, "revision")?;
    let id = required(&prior, "id")?;
    rpc(
        json!({"action":"layout","version":1,"fields":[{"id":"vendor","label":"Vendor","type":"text"},{"id":"team","label":"Team","type":"text"}]}),
    )?;
    records::propose(
        &*store.db()?,
        id,
        "vendor",
        &json!({"value":"Cedar","state":"verified","revision":rev,"run":"review"}),
    )?;
    rpc(
        json!({"action":"review","entries":[{"file":id,"field":"vendor","revision":rev,"run":"review"}],"decision":"accept"}),
    )?;
    assert_eq!(rpc(json!({"action":"info"}))?["review"], 0);

    let edited=store.files("edit",&json!({"path":file,"revision":rev,"changes":[{"type":"replaceText","find":"Cedar","value":"Unpublished"}]}))?;
    assert_eq!(row()?["state"], "conflict");
    scan()?;
    assert_eq!(row()?["state"], "conflict");
    for q in ["Cedar", "Unpublished"] {
        assert_eq!(
            rpc(json!({"action":"search","query":q}))?["items"],
            json!([])
        );
    }
    let draft = store.snapshot(&file)?;
    assert!(draft.dirty, "{edited}");
    store.files("reload", &json!({"path":file,"revision":draft.rev}))?;
    scan()?;
    assert_eq!(row()?["cells"]["vendor"]["value"], "Cedar");
    fs::write(&file, "Vendor Willow\n")?;
    scan()?;
    let changed = row()?;
    assert_eq!(changed["status"], "stale");
    rpc(
        json!({"action":"manual","field":"team","file":id,"revision":changed["revision"],"value":"Design"}),
    )?;
    let info = rpc(json!({"action":"info"}))?;
    assert_eq!(info["changed"], 1);
    assert_eq!(info["review"], 1);
    assert_eq!(rpc(json!({"action":"records","review":true}))?["total"], 1);
    rpc(
        json!({"action":"review","decision":"dismiss","entries":[{"file":id,"revision":changed["revision"]}]}),
    )?;
    let dismissed = row()?;
    assert_eq!(dismissed["status"], "ready");
    assert_eq!(dismissed["cells"]["team"]["value"], "Design");
    assert!(dismissed["cells"]["vendor"]["value"].is_null());
    assert_eq!(rpc(json!({"action":"info"}))?["review"], 0);
    assert_eq!(
        rpc(json!({"action":"history","file":id,"field":"vendor"}))?[0]["detail"]["value"],
        "Cedar"
    );
    Ok(())
}

#[test]
fn empty_schema_project_keeps_review_count_zero_until_fields_exist() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let docs = dir.path().join("docs");
    fs::create_dir(&docs)?;
    fs::write(docs.join("one.txt"), "Invoice Cedar\n")?;
    let store = Store::start(dir.path())?;
    let index = Indexer::default();
    let proj = create(&store, &json!({"roots":[docs],"name":"InboxCheck"}))?["id"].clone();
    let rpc = |mut body: Value| -> Result<Value> {
        body["project"] = proj.clone();
        dispatch(&store, &index, &body)
    };
    rpc(json!({"action":"index"}))?;
    assert!(index.next(&store)?);
    let info = rpc(json!({"action":"info"}))?;
    assert_eq!(info["files"], 1);
    assert_eq!(info["review"], 0);
    assert_eq!(info["changed"], 1);
    assert_eq!(rpc(json!({"action":"records","review":true}))?["total"], 0);
    rpc(
        json!({"action":"layout","version":1,"fields":[{"id":"vendor","label":"Vendor","type":"text"}]}),
    )?;
    assert_eq!(rpc(json!({"action":"info"}))?["review"], 1);
    assert_eq!(rpc(json!({"action":"records","review":true}))?["total"], 1);
    Ok(())
}
