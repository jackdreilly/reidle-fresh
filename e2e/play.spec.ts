import { expect, test } from "@playwright/test";
import { signIn, sql, typeWord } from "./helpers";

test("daily game: play, win, appear on the leaderboard, cannot replay", async ({ page }) => {
  await signIn(page, "erin", "/play");
  const answer = sql("select upper(answer) from daily_words where league_id = 1 and day = current_date");
  await expect(page).toHaveURL(/\/play$/);
  await page.getByRole("button", { name: "Start" }).click();
  // starting word is forced and auto-submitted; wait for it to land
  await expect(page.locator("div.font-bold").first()).toBeVisible();
  await page.waitForTimeout(500);
  await typeWord(page, answer);
  await expect(page.getByText(/^\d+:\d{2}$/).first()).toBeVisible();
  await expect.poll(() => sql("select count(*) from submissions where name='erin' and day=current_date and challenge_id is null")).toBe("1");

  await page.goto("/stats/today");
  await expect(page.getByRole("row").filter({ hasText: "erin" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Play", exact: true })).toHaveCount(0); // nav hides Play once played
  await page.goto("/play");
  await expect(page).toHaveURL(/\/stats\/daily\//); // already played -> home
});

test("after winning, the in-app home link shows today's pastes and playbacks without a reload", async ({ page }) => {
  await signIn(page, "ivan");
  // Stay inside the SPA the whole time, like a player: stats -> Play -> win -> dog.
  await page.goto("/stats/today");
  await expect(page.locator("td.invisible, a.invisible").first()).toBeAttached();
  await page.locator('aside a[href="/play"]').click();
  await expect(page).toHaveURL(/\/play$/);
  const answer = sql("select upper(answer) from daily_words where league_id = 1 and day = current_date");
  await page.getByRole("button", { name: "Start" }).click();
  await expect(page.locator("div.font-bold").first()).toBeVisible();
  await page.waitForTimeout(500);
  await typeWord(page, answer);
  await expect.poll(() => sql("select count(*) from submissions where name='ivan' and day=current_date and challenge_id is null")).toBe("1");

  await page.getByRole("link", { name: "Reidle Logo" }).click(); // the dog: client-side nav, no reload
  await expect(page).toHaveURL(/\/stats\/daily\//);
  await expect(page.getByRole("row").filter({ hasText: "ivan" })).toBeVisible();
  await expect(page.locator("td.invisible, a.invisible")).toHaveCount(0);
  await expect(page.locator('a[href="/play"]:visible')).toHaveCount(0);
});

test("today's pastes and playbacks stay hidden until you have played", async ({ page }) => {
  await signIn(page, "frank");
  const id = sql("select submission_id from submissions where name='bob' and day = current_date and challenge_id is null");
  await page.goto(`/submissions/${id}/playback`);
  await expect(page.getByText("You need to play today to see this")).toBeVisible();
  await page.goto("/stats/today");
  await expect(page.locator("td.invisible, a.invisible").first()).toBeAttached();
});

test("practice game loads with a stable word via URL params", async ({ page }) => {
  await signIn(page, "grace", "/practice");
  await expect(page).toHaveURL(/\/practice\?word=\d+&startingWord=\d+/);
  await expect(page.getByText("Practice").first()).toBeVisible();
});

test("loading /play never starts the clock or leaks the word; only the Start POST does", async ({ page }) => {
  await signIn(page, "grace");
  const count = () => sql("select count(*) from checkpoints where name='grace' and day=current_date");
  const word = sql("select upper(answer) from daily_words where league_id = 1 and day = current_date");

  // visit, reload, prefetch-style revisits: none of it may create a checkpoint or expose the answer
  const bodies: string[] = [];
  page.on("response", async (r) => { if (r.url().includes("/rpc/")) bodies.push(await r.text().catch(() => "")); });
  await page.goto("/play");
  await page.reload();
  await page.goto("/stats/today");
  await page.locator('aside a[href="/play"]').hover();
  await page.goto("/play");
  await expect(page.getByRole("button", { name: "Start" })).toBeVisible();
  expect(count()).toBe("0");
  expect(bodies.join("")).not.toContain(word);

  // pressing Start is the single start event; it is idempotent and survives reload (clock keeps running)
  await page.getByRole("button", { name: "Start" }).click();
  await expect(page.getByRole("button", { name: "Start" })).toHaveCount(0);
  expect(count()).toBe("1");
  const startedAt = sql("select created_at from checkpoints where name='grace'");
  await page.waitForTimeout(1200);
  await page.reload();
  await expect(page.getByRole("button", { name: "Start" })).toHaveCount(0); // resumes, no new start gate
  expect(sql("select created_at from checkpoints where name='grace'")).toBe(startedAt);
});

test("timer starts at ~0 even when the device clock is minutes off", async ({ page }) => {
  await page.clock.install({ time: Date.now() + 5 * 60_000 }); // device clock 5 minutes fast
  await signIn(page, "heidi", "/play");
  await page.getByRole("button", { name: "Start" }).click();
  await expect(page.getByText(/^0:0\d$/).first()).toBeVisible({ timeout: 10_000 });
});

const historyLen = (name: string) => sql(`select jsonb_array_length(history) from checkpoints where name='${name}'`);

test("resuming on another device keeps every guess already made", async ({ page, browser }) => {
  await signIn(page, "judy", "/play");
  await page.getByRole("button", { name: "Start" }).click();
  await expect.poll(() => historyLen("judy")).toBe("1"); // auto-scored starting word saved
  // two more guesses made on this device
  sql(`update checkpoints set history = history || (select jsonb_agg(jsonb_build_array(jsonb_build_object('letter','X','score',2))) from generate_series(1,2)) where name='judy'`);

  const other = await browser.newPage(); // a second device: no local copy
  // Saves can land out of order: hold back any save of an empty board, as a slow network would.
  await other.route("**/rpc/save_checkpoint", async (r) => {
    if (JSON.parse(r.request().postData() ?? "{}").p_history?.length === 0) await new Promise((f) => setTimeout(f, 700));
    await r.continue();
  });
  await signIn(other, "judy", "/play");
  await expect(other.getByTestId("board")).toBeVisible();
  await other.waitForTimeout(1500); // let any mount-time saves land
  expect(historyLen("judy")).toBe("3"); // opening the game never wipes the saved guesses
  await other.reload();
  await expect(other.getByTestId("board")).toBeVisible();
  await other.waitForTimeout(1500);
  expect(historyLen("judy")).toBe("3");
  await other.close();
});

test("progress whose save never reached the server is kept on this device and re-sent", async ({ page }) => {
  await signIn(page, "mallory", "/play");
  await page.getByRole("button", { name: "Start" }).click();
  await expect.poll(() => historyLen("mallory")).toBe("1");
  let blocked = true;
  await page.route("**/rpc/save_checkpoint", (r) => (blocked ? r.abort() : r.continue()));
  await typeWord(page, "ZZZZZ"); // not a word: +5s penalty, whose save is lost
  await expect(page.getByText("Not a word")).toBeVisible();
  await page.waitForTimeout(500);
  expect(sql("select penalty from checkpoints where name='mallory'")).toBe("0");

  blocked = false;
  await page.reload();
  await expect.poll(() => sql("select penalty from checkpoints where name='mallory'")).toBe("5");
});

test("a double Enter or held Enter on a rejected guess shows one message, one shake, one penalty", async ({ page }) => {
  await signIn(page, "grace", "/practice");
  await expect(page.getByTestId("keyboard")).toBeVisible();
  await expect(page.getByText("Loading...")).toHaveCount(0);
  for (const ch of "ZZZZZ") await page.keyboard.press(ch);
  // Two Enters back to back (a double tap), then a held Enter (auto-repeat events).
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.down("Enter");
  await page.evaluate(() => {
    for (let i = 0; i < 3; i++) {
      self.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true }));
    }
  });
  await page.keyboard.up("Enter");
  await expect(page.getByText("Not a word")).toBeVisible();
  await expect(page.getByText("Need 5 letters")).toHaveCount(0);
  // One rejected guess = one shake (the row re-mounts once) and a single +5s penalty.
  await expect(page.locator(".row-shake")).toHaveCount(1);
  // Typing on the cleared row doesn't score letter by letter.
  for (const ch of "AB") await page.keyboard.press(ch);
  await expect(page.getByText("Need 5 letters")).toHaveCount(0);
  // A short guess still says so.
  await page.keyboard.press("Enter");
  await expect(page.getByText("Need 5 letters")).toBeVisible();
});

test("a started but unfinished daily shows Resume instead of Play, on any device", async ({ page, browser }) => {
  await signIn(page, "quinn", "/stats/today");
  await expect(page.getByRole("link", { name: "▶ Play today's word" })).toBeVisible();
  await page.goto("/play");
  await page.getByRole("button", { name: "Start" }).click();
  await expect(page.getByTestId("board")).toBeVisible();
  await page.goto("/stats/today");
  await expect(page.getByRole("link", { name: "▶ Resume today's word" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Resume", exact: true }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "Play", exact: true })).toHaveCount(0);

  const other = await browser.newPage(); // nothing cached: the server says it's started
  await signIn(other, "quinn", "/stats/today");
  await expect(other.getByRole("link", { name: "▶ Resume today's word" })).toBeVisible();
  await other.close();
});

test("a win whose submit is lost to the network is kept: no second guess, no extra time", async ({ page }) => {
  await signIn(page, "netdrop", "/play");
  const answer = sql("select upper(answer) from daily_words where league_id = 1 and day = current_date");
  await page.getByRole("button", { name: "Start" }).click();
  await expect.poll(() => historyLen("netdrop")).toBe("1");
  let blocked = true;
  await page.route("**/rpc/submit_daily", (r) => (blocked ? r.abort() : r.continue()));
  await typeWord(page, answer);
  await expect(page.getByText(/retrying/)).toBeVisible();
  // the winning row reached the checkpoint; the submit didn't
  await expect.poll(() => historyLen("netdrop")).toBe("2");
  const wonAfter = Number(sql("select extract(epoch from now() - created_at) from checkpoints where name='netdrop'"));

  // the app reloads while still offline: the game stays won, there is no row to guess on again
  await page.waitForTimeout(3000);
  await page.reload();
  await expect(page.getByText(/retrying/)).toBeVisible();
  await page.keyboard.type(answer);
  await page.keyboard.press("Enter");
  await expect.poll(() => historyLen("netdrop")).toBe("2");

  blocked = false;
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await expect.poll(() => sql("select count(*) from submissions where name='netdrop' and day=current_date")).toBe("1");
  const [time, paste] = sql("select time || '|' || paste from submissions where name='netdrop' and day=current_date").split("|");
  expect(paste.split("\n")).toHaveLength(2);
  expect(Number(time)).toBeLessThan(wonAfter + 1); // the time frozen at the first win, not after the reload
});

test("entering the same word again is ignored, not a second guess", async ({ page }) => {
  await signIn(page, "repeat", "/play");
  await page.getByRole("button", { name: "Start" }).click();
  await expect.poll(() => historyLen("repeat")).toBe("1");
  const first = sql("select string_agg(x->>'letter', '' order by i) from checkpoints, jsonb_array_elements(history->0) with ordinality t(x, i) where name='repeat'");
  await typeWord(page, first);
  await expect(page.getByText("Already guessed")).toBeVisible();
  await page.waitForTimeout(500);
  expect(historyLen("repeat")).toBe("1");
  expect(sql("select penalty from checkpoints where name='repeat'")).toBe("0");
});
