"""Offline tests of .github/workflows/ui-screenshots.yml. They run its own publishing steps.

python3 -I scripts/ui-screenshots-workflow.test.py
"""
import json, os, random, re, shutil, stat, struct, subprocess, sys, tempfile, textwrap, unittest, warnings, zipfile, zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

WORKFLOW = (Path(__file__).resolve().parent.parent / ".github/workflows/ui-screenshots.yml").read_text(encoding="utf-8")
SCREENSHOTS_JOB, PUBLISH_JOB = WORKFLOW.split("\n  publish:\n")
SHA, MERGE_SHA, TOKEN = "a" * 40, "b" * 40, "test-token-value"
REF = f"refs/ui-screenshots/pr-4/{SHA}/987-2"
LEAK = "LEAK_SENTINEL"

VIEWPORTS = {"1440x900": (1440, 900), "1024x768": (1024, 768), "390x844": (780, 1688), "320x568-font110": (640, 1136)}
SCREENS = [
    "01-login", "02-dashboard-idle", "03-upload-empty", "04-upload-approved", "05-bed-confirm-step1",
    "06-bed-confirm-step2", "07-upload-rejected", "08-dashboard-printing", "09-queue-drawer",
    "10-printer-detail", "11-dashboard-fault", "12-history", "13-profile", "14-admin",
]
LOGIN, LOGIN_FULL = "1440x900/01-login.png", "1440x900/01-login-full.png"


def step_script(name):
    step = PUBLISH_JOB.split(f"- name: {name}\n")[1].split("\n      - name: ")[0]
    return textwrap.dedent(step.split("        run: |\n")[1])


def chunk(kind, body):
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))


def png(width, height, *, color=2, interlace=0, raw=None, idat=None, extra=b"", tail=b"", level=9):
    if raw is None:
        raw = bytes(height * (1 + width * (4 if color == 6 else 3)))
    parts = idat if idat is not None else [zlib.compress(raw, level)]
    header = struct.pack(">IIBBBBB", width, height, 8, color, 0, 0, interlace)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + extra + b"".join(chunk(b"IDAT", p) for p in parts) + chunk(b"IEND", b"") + tail


def report(change=lambda rows: rows):
    rows = [
        {"size": size, "screen": screen, "overflowX": 0, "clipped": [], "overlapped": [], "covered": [], "errors": []}
        for screen in SCREENS for size in VIEWPORTS
    ]
    rows[0] |= {"overflowX": -15, "clipped": ['span.label "Usuário"']}
    return json.dumps(change(rows), ensure_ascii=False, indent=2).encode()


def first(**changes):
    return report(lambda rows: [{**rows[0], **changes}, *rows[1:]])


IMAGES = {size: png(*dims) for size, dims in VIEWPORTS.items()}
VALID = {f"{size}/{screen}.png": IMAGES[size] for size in VIEWPORTS for screen in SCREENS} | {"report.json": report()}


def write_zip(folder, files, *, extra=(), method=zipfile.ZIP_STORED, comment=b""):
    folder.mkdir(parents=True)
    with warnings.catch_warnings(), zipfile.ZipFile(folder / "artifact", "w", method) as archive:
        warnings.simplefilter("ignore")  # Duplicate names are one of the cases.
        archive.comment = comment
        for name, data in [*files.items(), *extra]:
            archive.writestr(name, data)
    return folder / "artifact"


class PublishTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="ui-screenshots-test-", ignore_cleanup_errors=True)
        self.addCleanup(folder.cleanup)
        self.temp = Path(folder.name)
        (self.temp / "validate.py").write_text(step_script("Validate both artifacts"), encoding="utf-8")

    def env(self, temp, **extra):
        return {
            **{key: os.environ[key] for key in ("PATH", "SYSTEMROOT", "TEMP") if key in os.environ},
            "RUNNER_TEMP": str(temp), "SOURCE_SHA": SHA, "TARGET_REF": REF, "GITHUB_SHA": MERGE_SHA,
            "GITHUB_REPOSITORY": "example-org/hub", "GITHUB_EVENT_NAME": "pull_request", "GITHUB_RUN_ID": "987",
            "GITHUB_RUN_ATTEMPT": "2", "GITHUB_SERVER_URL": "https://github.com", **extra,
        }

    def validate(self, temp):
        return subprocess.run([sys.executable, "-I", self.temp / "validate.py"], env=self.env(temp), capture_output=True, text=True)

    def test_valid_artifacts_reach_git_without_forcing_refs(self):
        full = {LOGIN_FULL: png(1440, 1800), "390x844/14-admin-full.png": png(780, 2200)}
        compressed = zlib.compress(bytes(900 * (1 + 1440 * 3)))
        seal = VALID | full | {LOGIN: png(1440, 900, idat=[compressed[:9], compressed[9:]])}
        write_zip(self.temp / "seal", seal, comment=LEAK.encode())
        write_zip(self.temp / "lapin", VALID, method=zipfile.ZIP_DEFLATED)
        result = self.validate(self.temp)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))

        server = self.temp / "server"
        remote = server / "example-org/hub.git"
        env = self.env(
            self.temp, GITHUB_SERVER_URL=server.as_uri(), GIT_DIR=str(self.temp / "snapshot.git"), GIT_WORK_TREE=str(self.temp / "stage"),
            GITHUB_STEP_SUMMARY=str(self.temp / "summary.md"), GH_TOKEN=TOKEN, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
        )
        def git(*args, cwd=self.temp):
            isolated = self.env(self.temp, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file")
            return subprocess.run(["git", *args], cwd=cwd, env=isolated, capture_output=True, check=True).stdout

        git("init", "-q", "--bare", str(remote))
        env["GIT_ALLOW_PROTOCOL"] = "file"
        bash = lambda step: subprocess.run(
            [shutil.which("bash"), "-ec", step_script(step)], env=env, cwd=self.temp, capture_output=True, text=True,
        )
        for step in ("Commit the validated files", "Push a new ref"):
            result = bash(step)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn(TOKEN, result.stdout + result.stderr)

        # Same commands a reader with only git access uses.
        clone = self.temp / "clone"
        git("init", "-q", str(clone))
        self.assertIn(REF, git("ls-remote", server.as_uri() + "/example-org/hub.git", "refs/ui-screenshots/*").decode())
        git("fetch", "-q", server.as_uri() + "/example-org/hub.git", REF, cwd=clone)
        read = lambda name: git("show", f"FETCH_HEAD:{name}", cwd=clone)
        names = git("ls-tree", "-r", "--name-only", "FETCH_HEAD", cwd=clone).decode().split()
        self.assertEqual(sorted(names), sorted(["source.json", *(f"seal/{n}" for n in seal), *(f"lapin/{n}" for n in VALID)]))
        self.assertTrue(all(read(f"seal/{name}") == seal[name] for name in ("report.json", LOGIN, *full)))
        self.assertEqual(json.loads(read("source.json")), {
            "repository": "example-org/hub", "event": "pull_request", "sha": SHA, "capturedSha": MERGE_SHA, "ref": REF,
            "run": "https://github.com/example-org/hub/actions/runs/987/attempts/2",
        })
        self.assertIn(f"git fetch origin {REF}", (self.temp / "summary.md").read_text())

        # Another commit cannot replace a published ref.
        published = git("rev-parse", REF, cwd=remote)
        env["GIT_DIR"] = str(self.temp / "second.git")
        (self.temp / "stage/lapin" / LOGIN_FULL).write_bytes(full[LOGIN_FULL])
        self.assertEqual(bash("Commit the validated files").returncode, 0)
        self.assertNotEqual(bash("Push a new ref").returncode, 0)
        self.assertEqual(git("rev-parse", REF, cwd=remote), published)

    def test_push_helper_gives_git_the_token_from_the_environment(self):
        helper = re.search(r"-c (credential\.helper)='(.+?)' \\\n", step_script("Push a new ref"))
        result = subprocess.run(
            ["git", "-c", "credential.helper=", "-c", f"{helper[1]}={helper[2]}", "credential", "fill"],
            cwd=self.temp, input="protocol=https\nhost=example.invalid\n\n",
            env=self.env(self.temp, GH_TOKEN=TOKEN, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0"),
            capture_output=True, text=True,
        )
        self.assertIn(f"username=x-access-token\npassword={TOKEN}\n", result.stdout)
        self.assertNotIn(TOKEN, helper[0])

    def test_rejects_ambiguous_entries_even_with_valid_contents(self):
        link = zipfile.ZipInfo(LOGIN)
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        duplicate = report().replace(b'"size":', b'"size": "ignored", "size":', 1)
        for name, bad, entries, reason in (
            ("link", LOGIN, [(link, VALID[LOGIN])], "not a regular file"),
            ("duplicate", "report.json", [("report.json", duplicate)], "duplicate report field"),
        ):
            with self.subTest(name=name):
                root = self.temp / name
                write_zip(root / "seal", {k: v for k, v in VALID.items() if k != bad}, extra=entries)
                write_zip(root / "lapin", VALID)
                result = self.validate(root)
                self.assertEqual(result.returncode, 1)
                self.assertIn(reason, result.stderr)
                self.assertFalse((root / "stage").exists())

    def test_refuses_unexpected_artifacts_and_publishes_nothing(self):
        width, height = VIEWPORTS["1440x900"]
        blank = bytes(height * (1 + width * 3))
        packed = zlib.compress(blank)
        # Just under 2 MB each, but the ZIP shrinks the repeated rows: only the sum is over the limit.
        row = b"\0" + bytes(random.Random(0).choices(range(128), k=3072))

        def heavy(rows):
            huffman = zlib.compressobj(strategy=zlib.Z_HUFFMAN_ONLY)
            return png(1024, rows, idat=[huffman.compress(row * rows) + huffman.flush()])
        link = zipfile.ZipInfo(LOGIN)
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        without = lambda name: {key: data for key, data in VALID.items() if key != name}
        login = lambda data: lambda folder: write_zip(folder, VALID | {LOGIN: data})
        login_full = lambda data: lambda folder: write_zip(folder, VALID | {LOGIN_FULL: data})
        with_report = lambda data: lambda folder: write_zip(folder, VALID | {"report.json": data})
        entry = lambda name, data: lambda folder: write_zip(folder, VALID, extra=[(name, data)])

        def raw_file(data):
            def setup(folder):
                folder.mkdir()
                (folder / "artifact").write_bytes(data)
            return setup

        def patched(files, change, **options):
            def setup(folder):
                path = write_zip(folder, files, **options)
                path.write_bytes(change(path.read_bytes()))
            return setup

        def encrypted(data):
            flags = data.index(b"PK\x01\x02") + 8
            return data[:flags] + b"\x01" + data[flags + 1:]

        big = first(errors=["x" * 600_000])
        cases = {
            "no download": (lambda folder: None, "FileNotFoundError"),
            "empty download": (lambda folder: folder.mkdir(), "expected one ZIP file"),
            "folder instead of ZIP": (lambda folder: (folder / "sub").mkdir(parents=True), "expected one ZIP file"),
            "two files": (lambda folder: (write_zip(folder, VALID), (folder / "other").write_bytes(b"x")), "expected one ZIP file"),
            "not a ZIP": (raw_file(LEAK.encode()), "BadZipFile"),
            "ZIP over 32 MB": (raw_file(bytes((32 << 20) + 1)), "ZIP too large"),
            "missing image": (lambda folder: write_zip(folder, without(LOGIN)), "missing captures"),
            "missing report": (lambda folder: write_zip(folder, without("report.json")), "missing captures"),
            "extra file": (entry("summary.md", LEAK), "unexpected ZIP entry"),
            "error screenshot": (entry("error-1440x900.png", VALID[LOGIN]), "unexpected ZIP entry"),
            "path traversal": (entry(f"../{LEAK}.png", VALID[LOGIN]), "unexpected ZIP entry"),
            "git metadata": (entry(".git/config", LEAK), "unexpected ZIP entry"),
            "folder entry": (entry("1440x900/", b""), "unexpected ZIP entry"),
            "duplicate entry": (entry(LOGIN, VALID[LOGIN]), "unexpected ZIP entry"),
            "link entry": (lambda folder: write_zip(folder, without(LOGIN), extra=[(link, "other.png")]), "not a regular file"),
            "other compression": (lambda folder: write_zip(folder, VALID, method=zipfile.ZIP_BZIP2), "unexpected ZIP compression"),
            "encrypted entry": (patched(VALID, encrypted), "RuntimeError"),
            "forged entry size": (
                patched(VALID | {"report.json": big}, lambda data: data.replace(struct.pack("<I", len(big)), struct.pack("<I", 100)), method=zipfile.ZIP_DEFLATED),
                "BadZipFile",
            ),
            "image over 2 MB": (login(png(width, height, level=0)), "ZIP entry too large"),
            "report over 512 KB": (with_report(big), "ZIP entry too large"),
            "brand over 32 MB": (
                lambda folder: write_zip(
                    folder,
                    VALID | {f"1024x768/{s}.png": heavy(768) for s in SCREENS} | {f"1024x768/{s}-full.png": heavy(769) for s in SCREENS[:4]},
                    method=zipfile.ZIP_DEFLATED,
                ),
                "brand too large",
            ),
            "not a PNG": (login(f"<svg>{LEAK}</svg>".encode()), "not a PNG"),
            "PNG text": (login(png(width, height, extra=chunk(b"tEXt", b"k\0" + LEAK.encode()))), "unexpected PNG chunk"),
            "PNG checksum": (login(VALID[LOGIN][:-1] + b"\0"), "corrupt PNG chunk"),
            "PNG cut short": (login(VALID[LOGIN][:-6]), "corrupt PNG chunk"),
            "bytes after PNG": (login(png(width, height, tail=b"junk")), "corrupt PNG chunk"),
            "PNG without pixels": (login(png(width, height, idat=[])), "unexpected PNG chunk"),
            "RGBA PNG": (login(png(width, height, color=6)), "wrong PNG format"),
            "interlaced PNG": (login(png(width, height, interlace=1)), "wrong PNG format"),
            "phone at 1x": (lambda folder: write_zip(folder, VALID | {"390x844/01-login.png": png(390, 844)}), "wrong PNG height"),
            "wrong width": (login(png(width + 1, height)), "wrong PNG format"),
            "full page not taller": (login_full(png(width, height)), "wrong PNG height"),
            "full page too tall": (login_full(png(width, 16385, idat=[b"x"])), "wrong PNG height"),
            "corrupt pixels": (login(png(width, height, idat=[packed[:-1] + bytes([packed[-1] ^ 255])])), "error"),
            "pixels cut short": (login(png(width, height, idat=[packed[:-4]])), "wrong PNG data"),
            "data after pixels": (login(png(width, height, idat=[packed + b"\0"])), "wrong PNG data"),
            "chunk after pixels": (login(png(width, height, idat=[packed, b"\0"])), "wrong PNG data"),
            "too many pixels": (login(png(width, height, raw=blank + b"\0")), "wrong PNG data"),
            "PNG filter": (login(png(width, height, raw=b"\5" + blank[1:])), "wrong PNG filter"),
            "report not JSON": (with_report(LEAK.encode()), "JSONDecodeError"),
            "report not a list": (with_report(b"{}"), "report is not a list"),
            "NaN overflow": (with_report(first(overflowX=float("nan"))), "wrong overflowX"),
            "boolean overflow": (with_report(first(overflowX=True)), "wrong overflowX"),
            "nested finding": (with_report(first(errors=[{"text": LEAK}])), "wrong report findings"),
            "extra report field": (with_report(first(extra=LEAK)), "wrong report fields"),
            "repeated capture": (with_report(report(lambda rows: [rows[1], *rows[1:]])), "wrong report captures"),
            "partial report": (with_report(report(lambda rows: rows[1:])), "wrong report captures"),
        }

        # Each brand is refused on its own, even when the other one is valid.
        runs = [(label, "seal", "lapin") for label in cases] + [("missing report", "lapin", "seal")]

        def refuse(run):
            label, bad, good = run
            temp = self.temp / f"{label} {bad}"
            write_zip(temp / good, VALID)
            cases[label][0](temp / bad)
            return self.validate(temp), (temp / "stage").exists()

        with ThreadPoolExecutor(4) as pool:
            results = list(pool.map(refuse, runs))
        for (label, bad, _), (result, staged) in zip(runs, results):
            with self.subTest(label, brand=bad):
                self.assertEqual(result.returncode, 1)
                self.assertRegex(result.stderr, rf"^validation failed: {cases[label][1]}\n$")
                self.assertNotIn(LEAK, result.stdout + result.stderr)
                self.assertFalse(staged)

    def test_never_writes_into_an_existing_stage(self):
        for brand in ("seal", "lapin"):
            write_zip(self.temp / brand, VALID)
        (self.temp / "stage").mkdir()
        self.assertIn("FileExistsError", self.validate(self.temp).stderr)
        self.assertEqual(list((self.temp / "stage").iterdir()), [])


class WorkflowTest(unittest.TestCase):
    def test_write_token_stays_away_from_project_code(self):
        self.assertNotIn("pull_request_target", WORKFLOW)
        self.assertNotIn("secrets.", WORKFLOW)
        self.assertIn("\npermissions: {}\n", WORKFLOW)
        self.assertIn("    permissions:\n      contents: read\n", SCREENSHOTS_JOB)
        self.assertIn("persist-credentials: false", SCREENSHOTS_JOB)
        self.assertNotIn("contents: write", SCREENSHOTS_JOB)
        self.assertEqual(set(re.findall(r"uses: (\S+)@", PUBLISH_JOB)), {"actions/download-artifact"})
        self.assertIsNone(re.search(r"\b(npm|npx|node|checkout|cache)\b", PUBLISH_JOB))
        self.assertEqual(WORKFLOW.count("github.token"), 1)
        self.assertIn("github.token", PUBLISH_JOB.split("- name: Push a new ref\n")[1])
        self.assertNotIn("$GH_TOKEN", step_script("Push a new ref").split("push -q")[1])
        self.assertIsNone(re.search(r"--force|\+HEAD|refs/heads/\$|refs/tags", PUBLISH_JOB))

    def test_actions_are_official_and_pinned(self):
        for use in re.findall(r"uses: (.+)", WORKFLOW):
            self.assertRegex(use, r"^actions/[a-z-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$")

    def test_publishes_only_complete_runs_of_trusted_origin(self):
        self.assertIn("    needs: screenshots\n", PUBLISH_JOB)
        condition = PUBLISH_JOB.split("    if: >-\n")[1].split("    runs-on:")[0]
        self.assertIsNone(re.search(r"always|cancelled|failure", condition))
        for guard in (
            "success() && needs.screenshots.result == 'success'",
            "github.event.repository.fork == false",
            "github.event.pull_request.head.repo.full_name == github.repository",
            "github.event.pull_request.base.ref == github.event.repository.default_branch",
            "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
            "github.actor != 'dependabot[bot]'",
            "github.triggering_actor != 'dependabot[bot]'",
            "github.event.pull_request.user.login != 'dependabot[bot]'",
        ):
            self.assertIn(guard, condition)
        for brand in ("seal", "lapin"):
            self.assertIn(f"name: ui-screenshots-{brand}-${{{{ github.run_attempt }}}}\n", PUBLISH_JOB)
            self.assertIn(f"path: ${{{{ runner.temp }}}}/{brand}\n", PUBLISH_JOB)
        self.assertEqual(PUBLISH_JOB.count("skip-decompress: true"), 2)
        self.assertEqual(PUBLISH_JOB.count("digest-mismatch: error"), 2)
        self.assertIn("name: ui-screenshots-${{ matrix.brand }}-${{ github.run_attempt }}", SCREENSHOTS_JOB)
        self.assertIn("refs/ui-screenshots/", PUBLISH_JOB)
        self.assertIn("${{ github.run_id }}-${{ github.run_attempt }}", PUBLISH_JOB)

    def test_job_env_uses_only_contexts_available_there(self):
        # GitHub rejects the whole file when a job level env reads runner or env.
        for block in re.findall(r"(?m)^    env:\n((?:      .+\n)+)", WORKFLOW):
            self.assertNotRegex(block, r"\b(runner|env|steps|job)\.")

    def test_captures_the_merge_with_the_base_branch(self):
        # A branch created before these scripts existed has no scripts/ui-screenshots.mjs.
        checkout = SCREENSHOTS_JOB.split("- name: Checkout repository\n")[1].split("- name:")[0]
        self.assertNotIn("ref:", checkout)


if __name__ == "__main__":
    unittest.main()
