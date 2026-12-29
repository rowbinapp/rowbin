use tauri::{
    AppHandle, Wry,
    menu::{Menu, MenuBuilder, MenuItem, SubmenuBuilder, WINDOW_SUBMENU_ID},
};

pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let action = |id: &str, label: &str, shortcut: &str| {
        MenuItem::with_id(app, id, label, true, Some(shortcut))
    };
    let application = SubmenuBuilder::new(app, "Rowbin")
        .about(None)
        .separator()
        .item(&action("settings", "Settings…", "CmdOrCtrl+,")?)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .separator()
        .quit()
        .build()?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&action("new", "New File…", "CmdOrCtrl+N")?)
        .item(&action("open", "Open File…", "CmdOrCtrl+O")?)
        .item(&action("folder", "Open Folder…", "CmdOrCtrl+Shift+O")?)
        .separator()
        .item(&action("save", "Save", "CmdOrCtrl+S")?)
        .item(&action("save-as", "Save As…", "CmdOrCtrl+Shift+S")?)
        .separator()
        .item(&action("close-tab", "Close Tab", "CmdOrCtrl+W")?)
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&action("explorer", "Toggle File Explorer", "CmdOrCtrl+\\")?)
        .item(&action("actions", "Actions…", "CmdOrCtrl+J")?)
        .item(&action("activity", "Agent Activity", "CmdOrCtrl+Shift+J")?)
        .separator()
        .fullscreen()
        .build()?;
    let window = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "Window")
        .minimize()
        .maximize()
        .build()?;
    MenuBuilder::new(app)
        .items(&[&application, &file, &edit, &view, &window])
        .build()
}
