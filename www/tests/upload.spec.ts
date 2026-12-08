import { test, expect, Page } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The "Upload Project" button (chimpanzee-ui's upload.ts). Playwright hands
// the folder straight to the page's folder input, which is what macOS's
// folder dialog does; only the dialog itself is skipped.

const OPENCAT = path.resolve(__dirname, "../src/assets/OpenCatEsp32S3");
const GREETING = "Hello from uploaded folder!";
// The file types upload.ts loads
const LOADED = /\.(ino|h|hpp|c|cpp|md|txt|properties)$/i;

let tmp: string;
test.beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quaddle-upload-"));
});
test.afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Write a project folder: path inside the folder -> contents
function makeFolder(name: string, files: Record<string, string | Buffer>) {
  const dir = path.join(tmp, name);
  for (const [file, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), contents);
  }
  return dir;
}

// A small sketch that prints `greeting` on boot
function greeter(greeting: string) {
  return (
    `void setup() {\n  Serial.begin(115200);\n  Serial.println(${JSON.stringify(greeting)});\n}\n` +
    "void loop() { delay(100); }\n"
  );
}

// The Quaddle firmware, renamed and with a boot message that a second
// top-level .ino supplies -- Arduino compiles every top-level .ino as one
// sketch -- plus .ino files in subfolders that would not compile, which
// Arduino ignores, and files upload.ts must skip
function makeTestBot() {
  const files: Record<string, string | Buffer> = {};
  const ino = fs.readFileSync(path.join(OPENCAT, "OpenCatEsp32S3.ino"), "utf8");
  const changed = ino.replace('"Hello Quaddle!"', "uploadGreeting()");
  expect(changed, 'OpenCatEsp32S3.ino no longer prints "Hello Quaddle!"').not.toBe(ino);
  files["UploadTestBot.ino"] = changed;
  files["Greeting.ino"] = `const char *uploadGreeting() { return ${JSON.stringify(GREETING)}; }\n`;
  files["examples/Blink/Blink.ino"] = '#error "an example is not part of the sketch"\n';
  for (const name of fs.readdirSync(path.join(OPENCAT, "src"), { recursive: true }) as string[]) {
    const file = path.join(OPENCAT, "src", name);
    if (fs.statSync(file).isFile() && !name.split(path.sep).some((p) => p.startsWith("."))) {
      files[`src/${name.split(path.sep).join("/")}`] = fs.readFileSync(file);
    }
  }
  // An .ino in src/ that would not compile: Arduino leaves it out
  files["src/src.ino"] = '#error "an .ino in src/ is not part of the sketch"\n';
  const expected = Object.keys(files).filter((file) => LOADED.test(file));

  // To be skipped
  Object.assign(files, {
    "build/UploadTestBot.ino.bin": Buffer.from([0, 1, 2, 3]),
    "build/generated.h": "// build output",
    ".DS_Store": "junk",
    "src/.DS_Store": "junk",
    ".git/HEAD.h": "junk",
    "photo.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    "huge.h": "a".repeat(1024 * 1024 + 1),
  });
  return { dir: makeFolder("UploadTestBot", files), expected };
}

async function openSim(page: Page) {
  await page.goto("/");
  await expect(page.locator("#fileTabScroll .file-tab").first()).toBeVisible();
}

const tabNames = (page: Page) =>
  page.locator("#fileTabScroll .file-tab span:last-child").allTextContents();

async function upload(page: Page, dir: string) {
  await page.locator("#uploadInput").setInputFiles(dir);
}

// Uploads that cannot compile are refused and leave the project as it was
async function expectRefused(page: Page, dir: string, message: RegExp) {
  const before = await tabNames(page);
  const dialog = page.waitForEvent("dialog");
  await upload(page, dir);
  const alert = await dialog;
  expect(alert.message()).toMatch(message);
  await alert.accept();
  expect(await tabNames(page)).toEqual(before);
}

test("Upload Project is the third sidebar button, before Download, and opens a folder picker", async ({ page }) => {
  await openSim(page);
  const ids = await page
    .locator("#projectSidebar button")
    .evaluateAll((buttons) => buttons.map((b) => b.id));
  expect(ids).toEqual(["projectDialogButton", "toggleExplorerButton", "uploadButton", "downloadButton"]);
  const chooser = page.waitForEvent("filechooser");
  await page.locator("#uploadButton").click();
  expect((await chooser).isMultiple()).toBe(true);
  await expect(page.locator("#uploadInput")).toHaveAttribute("webkitdirectory", "");
});

test("a folder that is not an Arduino sketch is refused", async ({ page }) => {
  await openSim(page);
  await expectRefused(
    page,
    makeFolder("NoIno", { "notes.md": "# hi" }),
    /no \.ino file at the top of the project/,
  );
  // An .ino in a subfolder is not a sketch
  await expectRefused(
    page,
    makeFolder("NestedOnly", { "examples/Blink/Blink.ino": "" }),
    /ignores \.ino files in subfolders, like examples\/Blink\/Blink\.ino/,
  );
  // Several top-level ones are, if one is named after the folder
  await expectRefused(
    page,
    makeFolder("TwoTop", { "a.ino": "", "b.ino": "", "src/c.ino": "" }),
    /2 \.ino files at its top \(a\.ino, b\.ino\).*named after the folder \(TwoTop\.ino\)/,
  );
});

test("an uploaded folder replaces the project, compiles and runs", async ({ page }) => {
  const { dir, expected } = makeTestBot();
  await openSim(page);
  await upload(page, dir);

  // The folder's sources, and nothing else, replaced the project
  await expect(page.locator("#fileTabScroll .file-tab.active")).toHaveText(/UploadTestBot\.ino$/);
  expect((await tabNames(page)).sort()).toEqual(expected.sort());
  // The .ino files Arduino ignores are still in the file view
  await expect(page.locator("#explorerFiles")).toContainText("examples");
  await expect(page.locator("#explorerFiles")).toContainText("src.ino");

  // It compiles on the local compile service and the simulator runs it
  await expect(page.locator("#loading")).toBeHidden({ timeout: 60_000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#outputContent")).toContainText("Compile successful", {
    timeout: 150_000,
  });
  await expect(page.locator("#serialMonitor")).toContainText(GREETING, { timeout: 30_000 });
});

// The built-in project still compiles, now that its nested .ino files
// (src/display_test.ino, src/src.ino) are in the file view: Compile leaves
// them out, as Arduino does
test("the built-in project shows its nested .ino files and still compiles", async ({ page }) => {
  await openSim(page);
  await expect(page.locator("#fileTabScroll .file-tab.active")).toHaveText(/OpenCatEsp32S3\.ino$/);
  await expect(page.locator("#explorerFiles")).toContainText("display_test.ino");
  await expect(page.locator("#loading")).toBeHidden({ timeout: 60_000 });
  await page.locator("#runButton").click();
  await expect(page.locator("#outputContent")).toContainText("Compile successful", {
    timeout: 150_000,
  });
  await expect(page.locator("#serialMonitor")).toContainText("Hello Quaddle!", { timeout: 30_000 });
});

// Which compile service the page uses depends on where it is served from: the
// built site, served under each host, records where Compile posts to
for (const [host, service] of [
  ["quaddle-sim-staging.pages.dev", "esp32-compile-api-v2-0-12-staging-452188812531.us-central1.run.app"],
  ["quaddle-sim.petoi.com", "esp32-compile-api-v2-0-12-452188812531.us-central1.run.app"],
]) {
  test(`${host} compiles on ${service.split("-452")[0]}`, async ({ page }) => {
    const docs = path.resolve(__dirname, "../../docs");
    await page.route(`https://${host}/**`, async (route) => {
      const file = new URL(route.request().url()).pathname.replace(/\/$/, "/index.html");
      const local = path.join(docs, decodeURIComponent(file));
      if (!fs.existsSync(local)) return route.fulfill({ status: 404 });
      await route.fulfill({ path: local });
    });
    const posted = new Promise<string>((resolve) =>
      page.route("**/compile", async (route) => {
        resolve(route.request().url());
        await route.abort();
      }),
    );
    await page.goto(`https://${host}/`);
    await expect(page.locator("#fileTabScroll .file-tab").first()).toBeVisible();
    await page.locator("#runButton").click();
    expect(new URL(await posted).host).toBe(service);
  });
}

// A folder loads asynchronously: the project buttons wait for the load, so a
// Compile click straight after choosing a big folder (which Playwright holds
// until the button is enabled) builds the folder just chosen, not the
// project still on screen
test("Compile straight after an upload builds the uploaded project", async ({ page }) => {
  const marker = "compiled the folder just uploaded";
  const files: Record<string, string> = {
    "BigBot.ino": `// ${marker}\nvoid setup() {}\nvoid loop() {}\n`,
  };
  for (let i = 0; i < 1500; i++) files[`src/part${i}.h`] = `// part ${i}\n${"//\n".repeat(200)}`;
  const dir = makeFolder("BigBot", files);

  await openSim(page);
  const sketch = new Promise<string>((resolve) =>
    page.route("**/compile", async (route) => {
      resolve(route.request().postDataBuffer()?.toString("latin1") ?? "");
      await route.abort();
    }),
  );
  await upload(page, dir);
  await page.locator("#runButton").click();
  const body = await sketch;
  expect(body).toContain(marker);
  // Sent under its own name, which the service names the sketch folder after
  expect(body).toContain('filename="BigBot.ino"');
  await expect(page.locator("#fileTabScroll .file-tab.active")).toHaveText(/BigBot\.ino$/);
});

// Download names the zip after the uploaded sketch
test("Download after an upload is named after the sketch", async ({ page }) => {
  const dir = makeFolder("ZipBot", { "ZipBot.ino": greeter("zip"), "src/a.h": "// a" });
  await openSim(page);
  await upload(page, dir);
  await expect(page.locator("#fileTabScroll .file-tab.active")).toHaveText(/ZipBot\.ino$/);
  const download = page.waitForEvent("download");
  await page.locator("#downloadButton").click();
  expect((await download).suggestedFilename()).toBe("ZipBot.zip");
});

// The page's buttons do not wait for the simulator. A static import of its
// wasm would hold up the module that wires them, so for the seconds the
// download takes Upload Project and Compile would be on screen and do
// nothing when clicked. Holds the wasm back until both have been used.
test("Upload Project and Compile work before the simulator has loaded", async ({ page }) => {
  const greeting = "Hello from before the simulator loaded!";
  const dir = makeFolder("EarlyBot", { "EarlyBot.ino": greeter(greeting) });
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/*.wasm", async (route) => {
    await released;
    await route.continue();
  });

  await openSim(page);
  await expect(page.locator("#loading")).toBeVisible();
  await upload(page, dir);
  await expect(page.locator("#fileTabScroll .file-tab.active")).toHaveText(/EarlyBot\.ino$/, {
    timeout: 10_000,
  });
  // The request goes out before the simulator exists; the sketch runs once it does
  const compiled = page.waitForResponse("**/compile", { timeout: 90_000 });
  await page.locator("#runButton").click();
  expect((await compiled).ok()).toBe(true);
  await expect(page.locator("#loading")).toBeVisible();
  release();
  await expect(page.locator("#loading")).toBeHidden({ timeout: 60_000 });
  await expect(page.locator("#outputContent")).toContainText("Compile successful");
  await expect(page.locator("#serialMonitor")).toContainText(greeting, { timeout: 30_000 });
});

// Not about uploads: the built site's simulator still runs the built-in
// firmware's skills. A deploy rebuilds the wasm from the esp32rs,
// gorilla-physics and gibbon-electronics checkouts, so this catches a change
// there that breaks the Quaddle. Reads the joints through
// `quaddleTestSimulator`, the test hook in src/sim.ts; joint_q() leads with
// the body's floating joint (a quaternion and a position), so the servo
// joints start at entry 7.
test("the built-in firmware boots and a skill moves the legs", async ({ page }) => {
  await openSim(page);
  await page.waitForFunction(() => (window as any).quaddleTestSimulator?.hybrid);
  await expect(page.locator("#serialMonitor")).toContainText("Hello Quaddle!", { timeout: 30_000 });
  const joints = () =>
    page.evaluate(() =>
      Array.from((window as any).quaddleTestSimulator.hybrid.joint_q() as Float32Array).slice(7),
    );
  // Let the boot pose settle, then sit
  await page.waitForTimeout(3_000);
  const before = await joints();
  await page.locator("#serialInput").fill("ksit");
  await page.locator("#serialInput").press("Enter");
  await expect
    .poll(
      async () => {
        const now = await joints();
        return Math.max(...now.map((q, i) => Math.abs(q - before[i])));
      },
      { timeout: 15_000, message: "no joint moved 15 degrees after ksit" },
    )
    .toBeGreaterThan((15 * Math.PI) / 180);
});

// A command sent while the firmware boots -- here, a motion button straight
// before Reset, which reboots it -- used to be fed into UART0 before
// Serial.begin, and the receiver's assertion panicked the wasm ("unreachable",
// then "recursive use of an object" on every frame after). Now it waits for
// the sketch's serial driver, and a reboot drops what was still queued.
test("a motion button around Reset does not crash, and the rebooted firmware answers", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await openSim(page);
  await page.waitForFunction(() => (window as any).quaddleTestSimulator?.hybrid);
  // Before the firmware is up, then around the reboot
  await page.getByRole("button", { name: "Sit", exact: true }).click();
  await page.locator("#resetButton").click();
  await page.getByRole("button", { name: "Sit", exact: true }).click();
  await page.locator("#resetButton").click();
  await expect(page.locator("#serialMonitor")).toContainText("Hello Quaddle!", { timeout: 30_000 });
  await page.waitForTimeout(3_000);
  expect(errors).toEqual([]);

  const joints = () =>
    page.evaluate(() =>
      Array.from((window as any).quaddleTestSimulator.hybrid.joint_q() as Float32Array).slice(7),
    );
  const before = await joints();
  await page.getByRole("button", { name: "Sit", exact: true }).click();
  await expect
    .poll(
      async () => {
        const now = await joints();
        return Math.max(...now.map((q, i) => Math.abs(q - before[i])));
      },
      { timeout: 15_000, message: "no joint moved 15 degrees after Sit" },
    )
    .toBeGreaterThan((15 * Math.PI) / 180);
  expect(errors).toEqual([]);
});
