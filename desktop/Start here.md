# Rowbin for Mac

Rowbin turns a folder of documents into a searchable project. Open **Rowbin.app**
on an Apple Silicon Mac running macOS 14 or later. For the portable build, keep
`rowbin` beside the application. The local build is ad hoc signed and the installer
is unsigned.

## Start with your files

Open a folder from **Files**. Use **New folder** to organize it. Choose
**…** next to a file or in its editor to rename, move, duplicate or send
it to Trash. A move keeps the draft, saved history and Rowbin links together.
Images, archives and other files without a reader have file actions too.

To try a batch, select several files in a folder and choose **Rename** or
**Move**. Check the preview and choose **Review changes**. Your saved
proposal appears in **Review inbox**. Correct a destination or skip a row,
save the review, then apply it. **Agent Activity** keeps the result. If
part of the batch stopped, choose **Review remaining**. **Undo** prepares
a separate review for unchanged files. New folders stay in place.

Choose **New project** to make a folder searchable. Under **Files → Add
files**, **Link in place** keeps an outside file at its original path and
out of project search. **Copy into project** saves a separate copy that
follows the destination folder's permissions. Remove a local link at any
time without deleting the original.

Use the optional **Setup guide** to choose a work format. Change the
visible tools and default copy preference later in **Settings → Features**.

Try **Documents** for searching files and scans. In **General**, start an invoice
register with **New project → Project starter → Invoice register**. The
**Invoices & bookkeeping** workspace also offers **New invoice register** on
Home. Select a folder and choose **Create project**. Fill in values by hand
or use **Extract fields** with a provider to preview values for review.

## Check a report offline

1. With **Charts** enabled in **Settings → Features**, open `Examples/Sales.csv`.
2. Press **⌘J** and choose **Create chart**. Use **Quarter** as the category,
   **Revenue** as the value and **Sum** for aggregation. Choose **Save chart**.
3. Select **Show calculation** for Q1. The three months add up to 62,750.
   Click February to open B3. Reopen the chart from **Home → Chart library**
   or **Actions → Chart library** in a table or project.
4. Choose **Home → New project** and select `Examples/Invoices`. Search for
   `printer paper` with **⌘K** and open the result in `Cedar.txt`.

## Explore a dataset

Open `Examples/Orders.parquet` and filter for `North`. Select the statistics
icon next to **Revenue**, then **Sum**. Of the 3,012 matching orders, 2,409
contribute to the sum and 603 have missing amounts. Select an entry to open its row.
Click **Create chart** to compare totals, or **Export CSV** to save all matching
rows to a new file. Large CSV and TSV files open in the same read-only viewer.

## Use an agent

For Claude Code, open Terminal in the folder containing the portable CLI
and run `./rowbin mcp install claude`. For Codex use `./rowbin mcp install codex`.
Choose a folder such as `Examples` and review permissions before confirming.
Start a fresh agent session. Use `./rowbin mcp clients` for other agents.

### Connect in the app

Choose **Connect an agent** after adding a file or creating a project.
You can also choose **Not now** and return to **MCP access → Share folder**.
Choose a dedicated folder, then select **Review access → Connect and verify**.
Follow the instructions for each client. By default agents can read files and
drafts in that folder and propose changes. Edits need your approval.
Under **Advanced permissions**, **Organize other file types** is off by
default. Turn it on only for connections that need to manage those files.
It covers the entire shared folder and its subfolders.
When creating a project, check a connection to share its register and page.
Revoke individual connections in **Settings → MCP access**. With an
eligible connection, choose **Prepare task**, enter instructions, check
the preview and click **Copy task**. Paste it into the client yourself.
Open a file, select the relevant text or cells, then choose **⌘J → Ask → MCP client**.
Check the task before pasting it into your client. The selection describes the task.
The connection determines which files the client can read.

For file organization, ask the client to use `rowbin_propose_changeset` and
return one review link. The batch needs your approval in Rowbin. The
connection's separate permissions for direct file operations still apply.

Use **⇧⌘J** for Agent Activity and the **Review inbox** for pending decisions.
You can also configure a provider in Settings and run an action in Rowbin.
Remote providers and external clients may receive data you share with them.

## Try the command line

Run these commands from the folder containing this guide and the portable app.

```sh
./rowbin --version
./rowbin changes list
./rowbin list Examples
./rowbin --json status Examples/Sales.csv
./rowbin inspect Examples/Sales.csv
./rowbin dataset calculation Examples/Orders.parquet --search North --sum Revenue --limit 5
./rowbin query --file Examples/Sales.csv "SELECT Quarter, SUM(Revenue) FROM data GROUP BY Quarter"
```

With the installer, the command is `/usr/local/bin/rowbin`. Your private workspace
lives in `~/Library/Application Support/Rowbin`. Keep a backup of any original files
you intend to replace. For a separate copy, choose **Save As**.
