# UI screenshots

The **UI screenshots** workflow captures 14 screens at four viewport sizes for each installation profile. It uses a temporary Hub with mock printers and an in-memory database. A successful run means the captures completed. Review the findings in the run summary and each profile's `report.json` before accepting the layout.

## Find a specific run

The run keeps the artifacts for seven days. Failed captures can include partial reports and diagnostic PNGs. Git publication requires both profiles to succeed in the same attempt. Use **Re-run all jobs** to produce a fresh pair.

Git publication runs for same-repository pull requests into the default branch and manual runs on that branch. Forks and Dependabot are excluded. Each published snapshot has a separate ref.

    refs/ui-screenshots/pr-<number>/<head-sha>/<run-id>-<attempt>
    refs/ui-screenshots/manual/<sha>/<run-id>-<attempt>

Copy the exact ref from the publish job summary or list the available refs. For example, to find the snapshots for PR 4 and read one in PowerShell, replace the value of `$ref` with the matching second column.

```powershell
git ls-remote origin 'refs/ui-screenshots/pr-4/*'
$ref = 'refs/ui-screenshots/pr-4/<head-sha>/<run-id>-<attempt>'
git fetch --no-tags origin $ref
git show FETCH_HEAD:source.json
git ls-tree -r --name-only FETCH_HEAD
```

Check `sha` against the PR head and `run` against the requested attempt. For a PR, `capturedSha` identifies the merge commit GitHub tested with the base branch. Manual captures use the selected commit for both fields. The old `latest` ref is no longer updated.

To save a copy, use a new filename before another fetch changes `FETCH_HEAD`.

```powershell
git archive --format=zip --output="ui-$([guid]::NewGuid()).zip" FETCH_HEAD
```

Each profile directory (`seal/` and `lapin/`) holds `report.json` and the PNGs grouped by viewport. Files ending in `-full.png` show longer pages. Compare reports from the same profile using the same scenarios.

The validator allows 2 MiB per PNG, 512 KiB per report and 32 MiB per profile including the report. The two profiles together can add up to 64 MiB per ref, plus provenance and Git metadata. A sample of 90 PNGs for one profile used 17.8 MiB, or about 36 MiB for two similar profiles before Git deduplication. Git refs persist beyond artifact expiry. The workflow never prunes them.

## Capture locally

Use Node.js 24, installed workspace dependencies and Google Chrome. Set `PRINT_HUB_BRAND` to the same value for the build and capture. The browser driver is installed locally without adding a project dependency.

```sh
npm run build
npm install --no-save --ignore-scripts playwright-core@1.66.0
node scripts/ui-screenshots.mjs
```

The script prints a new directory under `out/`. An explicit destination must be new, with an existing parent or directly under `out/`. Existing paths, links and blank arguments are refused.

## Test offline

The generator tests use Node. The workflow tests use Python 3.10+, Git and Bash on `PATH`. They validate synthetic archives and publish to a disposable local Git repository. Neither test requires a build, Chrome or a GitHub account.

```sh
node --test scripts/ui-screenshots.test.mjs
python3 -I scripts/ui-screenshots-workflow.test.py
```
