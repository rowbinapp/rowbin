# Rowbin for Mac

Rowbin turns a folder of documents into a searchable project. Open **Rowbin.app**
on an Apple Silicon Mac running macOS 14 or later. For the portable build, keep
`rowbin` beside the application. The local build is ad hoc signed and the installer
is unsigned.

## Check a report offline

1. Choose **Continue offline** and open `Examples/Sales.csv`.
2. Press **⌘J** and choose **Create chart**. Use **Quarter** as the category,
   **Revenue** as the value and **Sum** for aggregation. Choose **Show calculation**
   for Q1. The three months add up to 62,750. Click February to open B3.
3. Choose **Home → New project** and select `Examples/Invoices`. Search for
   `printer paper` with **⌘K** and open the result in `Cedar.txt`.

## Explore a dataset

Open `Examples/Orders.parquet` and filter for `North`. Select the statistics
icon next to **Revenue**, then **Sum**. Of the 3,012 matching orders, 2,409
contribute to the sum and 603 have missing amounts. Select an entry to open its row.
Click **Create chart** to compare totals, or **Export CSV** to save all matching
rows to a new file. Large CSV and TSV files open in the same read-only viewer.

## Use an agent

Choose **MCP access** to share a folder with a client. Review the folder and permissions.
Open a file, select the relevant text or cells, then choose **⌘J → Ask → MCP client**.
Check the task before pasting it into your client. The selection describes the task.
The connection determines which files the client can read.

Use **⇧⌘J** for Agent Activity and the **Review inbox** for pending decisions.
You can also configure a provider in Settings and run an action in Rowbin.
Remote providers and external clients may receive data you share with them.

## Try the command line

Run these commands from the folder containing this guide and the portable app.

```sh
./rowbin --version
./rowbin inspect Examples/Sales.csv
./rowbin dataset calculation Examples/Orders.parquet --search North --sum Revenue --limit 5
./rowbin query --file Examples/Sales.csv "SELECT Quarter, SUM(Revenue) FROM data GROUP BY Quarter"
```

With the installer, the command is `/usr/local/bin/rowbin`. Your private workspace
lives in `~/Library/Application Support/Rowbin`. Keep a backup of any original files
you intend to replace. For a separate copy, choose **Save As**.
