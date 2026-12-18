import "./game.chunk.css";
import ErrorBar from "@/components/ErrorBar";
import TimerText from "@/components/TimerText";
import { Playback, PlaybackEvent, scoreColor } from "@/lib/playback";
import { BattleState, Checkpoint } from "@/lib/types";
import { loadWordle, ScoredWord, Scoring, ScoringHistory, Wordle, wordScorer } from "@/lib/wordle";
import {
  ChatMessage,
  PartyChatInput,
  PartyChatToast,
} from "@/components/PartyChat";
import { rpc } from "@/lib/supabase";
import { leagueId } from "@/lib/league";
import { flushPush } from "@/lib/push";
import { clearProgress, type Finished, finishProgress, saveProgress } from "@/lib/checkpoint";
import { getSession, patchSession, switchLeague } from "@/lib/session";
import { clearPrefetch, navigate } from "@/router";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import Confetti from "@/components/Confetti";
export type Battle = {
  battle_id: number;
  state: BattleState;
  
  users: string[];
  sendMessage?: (text: string) => void;
  broadcastMove?: (wordScore: ScoredWord, wordStr: string, isWin: boolean) => void;
  broadcastPenalty?: (penaltySeconds: number) => void;
  broadcastRestart?: (newState: BattleState) => void;
  penaltiesMap?: Record<string, number>;
  currentToast?: ChatMessage | null;
  dismissToast?: () => void;
};

interface GameProperties {
  word: string;
  isPractice: boolean;
  startingWord: string;
  winnersTime?: number | null;
  challenge_id?: number;
  battle?: Battle;
  winner?: string;
  name?: string;
  checkpoint?: Checkpoint;
  /** server clock minus client clock, in ms */
  clockOffset?: number;
}
/** A repeat of the same message inside this window (a double tap) doesn't flash or shake again. */
const REPEAT_MS = 500;
export default function Game(
  {
    word,
    startingWord,
    isPractice,
    winnersTime,
    challenge_id,
    winner,
    battle,
    name,
    checkpoint,
    clockOffset = 0,
  }: GameProperties,
) {
  // The server stamped the start; express it on this device's clock via the measured offset.
  const checkpointDate = () =>
    checkpoint?.created_at
      ? new Date(new Date(checkpoint.created_at).getTime() - clockOffset)
      : new Date();
  const isPlaying = !isPractice && !challenge_id && !battle && !!checkpoint;
  // the daily game belongs to the league it was started in, even if the app switches league meanwhile
  const [league] = useState(leagueId);
  const [playback, setPlayback] = useState<Playback>({ events: [] });
  const [penalties, setPenalties] = useState(checkpoint?.penalty ?? 0);
  const [startTime, setStartTime] = useState(checkpointDate());
  // The status-bar message. Only report() writes it; the id remounts the fading text, so a message
  // shows once per report (not again on unrelated re-renders like the battle penalty countdown).
  const [notice, setNotice] = useState({ text: "", id: 0 });
  const [wordle, setWordle] = useState<Wordle>();
  const [currentWord, setCurrentWordPrivate] = useState(
    battle?.state?.history?.length ? "" : startingWord,
  );
  const [previousWords, setPreviousWordsPrivate] = useState<ScoringHistory>([]);
  // Synchronous mirrors of the latest values: key handlers can fire several times
  // before a re-render, so they must not read stale closure state.
  const currentWordRef = useRef(currentWord);
  const previousWordsRef = useRef(previousWords);
  const [won, setWon] = useState<Date | null>(null);
  const [ticks, setTicks] = useState(0);
  const [candidates, setCandidates] = useState<string[]>([]);
  const [enableHelp, setEnableHelp] = useState(false);
  const [showUsers, setShowUsers] = useState(false);
  const [showLeaderboard, setShowLeaderboard] = useState(false);
  const [showPenaltyBox, setShowPenaltyBox] = useState(false);
  // Bumped on a rejected guess; the active row re-mounts with a shake.
  const [shake, setShake] = useState({ n: 0, row: -1 });
  // Set synchronously on a win, so an Enter that lands before the re-render can't score again.
  const doneRef = useRef(false);
  // A won daily game's submit, frozen at the winning guess and resent until the server has it.
  const finishedRef = useRef<Finished | null>(null);
  const lastReport = useRef({ text: "", at: -Infinity });
  const lastBattleMessage = useRef("");
  useEffect(() => {
    // Nothing to save before the first guess, and saving the still-empty board of a resumed game
    // would only race the restore below.
    if (!isPlaying || (!previousWords.length && !penalties)) {
      return;
    }
    saveProgress(word, startingWord, { penalty: penalties, history: previousWords, league });
  }, [isPlaying, penalties, previousWords]);
  useEffect(() => {
    if (!isPlaying || !checkpoint.history?.length) {
      return;
    }
    setPreviousWords(checkpoint.history);
    setCurrentWord("");
    // Already won (e.g. the winning guess was saved but the submit was lost to a dropped
    // connection, then the app reloaded): the first winning guess ends the game. Its time is the
    // one frozen on this device at the win; only if this device never saw the win is it "now".
    const last = checkpoint.history[checkpoint.history.length - 1];
    if (last.every((x) => x.score === Scoring.green)) {
      doneRef.current = true;
      const f = checkpoint.finished;
      if (f) {
        finishedRef.current = f;
        setPenalties(f.p_penalty);
        setWon(new Date(checkpointDate().getTime() + (f.p_time - f.p_penalty) * 1000));
      } else {
        setWon(new Date());
      }
    }
  }, [checkpoint, startingWord, word]);
  useEffect(() => {
    if (!battle) {
      return;
    }
    const incomingHistory = battle.state.history ?? [];
    if (incomingHistory.length >= previousWords.length || won) {
      setPreviousWords(incomingHistory);
    }
    const isGameOver = incomingHistory.length > 0 &&
      incomingHistory[incomingHistory.length - 1].every((x) =>
        x.score === Scoring.green
      );

    if (incomingHistory.length > 0 && battle.state.message) {
      // This effect re-runs on every state push; show each battle message once.
      const key = `${incomingHistory.length}|${battle.state.last_player}|${battle.state.message}`;
      if (
        (isGameOver || battle.state.last_player !== name) &&
        key !== lastBattleMessage.current
      ) {
        lastBattleMessage.current = key;
        report(battle.state.message, { record: false });
      }
    }
    if (!won && isGameOver) {
      setWon(new Date());
    }
    if (
      won &&
      (incomingHistory.length === 0 ||
        incomingHistory[incomingHistory.length - 1]?.some((x) =>
          x.score !== Scoring.green
        ))
    ) {
      doneRef.current = false;
      setWon(null);
      setStartTime(new Date());
      setCurrentWord(startingWord);
      report("");
    }
  }, [battle?.state, wordle, won]);
  useEffect(() => {
    // Auto-score the starting word, and only it: typing on an empty board must not score each letter.
    if (!previousWords.length && currentWord && currentWord === startingWord && wordle) {
      if (battle) {
        if (battle.state?.history && battle.state.history.length > 0) {
          setPreviousWords(battle.state.history);
          setCurrentWord("");
          return;
        }
      }
      scoreWord();
    }
  }, [currentWord, previousWords, wordle, battle?.state?.history]);
  function addPlayback(
    { l, b, c, s, e }: {
      l?: string;
      b?: boolean;
      c?: boolean;
      s?: ScoredWord;
      e?: { m: string; p: number };
    },
  ) {
    const event: PlaybackEvent = {
      time: (new Date().getTime() - startTime.getTime()),
      ...(l
        ? { letter: l }
        : b
        ? { backspace: true }
        : c
        ? { clear: true }
        : s
        ? { score: s }
        : e
        ? { error: { message: e.m, penalty: e.p } }
        : {}),
    };
    setPlayback((v) => {
      v.events.push(event);
      return v;
    });
  }
  function setCurrentWord(input: string | ((word: string) => string)) {
    const oldWord = currentWordRef.current;
    const newWord = typeof input === "string" ? input : input(oldWord);
    if (!newWord.length) {
      addPlayback({ c: true });
    } else if (newWord.length < oldWord.length) {
      addPlayback({ b: true });
    } else {
      addPlayback({ l: newWord.slice(newWord.length - 1) });
    }
    currentWordRef.current = newWord;
    setCurrentWordPrivate(newWord);
  }
  const doubleCandidates = useMemo(() => {
    if (!wordle) {
      return [];
    }
    return !isPractice
      ? candidates
      : candidates.filter((c) =>
        c.split("").every((l, i) =>
          [l, " ", "-", undefined].includes(currentWord[i])
        )
      );
  }, [currentWord, wordle, candidates]);
  // Practice hint: the first fill picks from answers matching what was typed; tapping again while
  // that fill is still on the board cycles through the other matches (shuffled, wraps around).
  const hintCycle = useRef<
    { list: string[]; i: number; inserted: string; guesses: number } | null
  >(null);
  function nextHint(): string {
    const c = hintCycle.current;
    if (
      c && c.inserted === currentWord && c.guesses === previousWords.length &&
      c.list.length
    ) {
      c.i = (c.i + 1) % c.list.length;
      c.inserted = c.list[c.i];
      return c.inserted;
    }
    let list = doubleCandidates.filter((w) => w !== currentWord);
    if (!list.length) list = candidates.filter((w) => w !== currentWord);
    if (!list.length) list = [...candidates];
    list = [...list];
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    hintCycle.current = {
      list,
      i: 0,
      inserted: list[0] ?? currentWord,
      guesses: previousWords.length,
    };
    return hintCycle.current.inserted;
  }
  function setPreviousWords(
    input: ScoringHistory | ((word: ScoringHistory) => ScoringHistory),
  ) {
    const words = typeof input === "object" ? input : input(previousWordsRef.current);
    addPlayback({ s: words[words.length - 1] });
    previousWordsRef.current = words;
    setPreviousWordsPrivate(words);
    setCandidates((candidates) =>
      candidates.filter((currentWord) =>
        wordScorer({
          wordle: wordle!,
          word,
          currentWord,
          previousWords: words,
        }) instanceof
          Array
      )
    );
  }
  useEffect(() => {
    async function helper() {
      const wordle = await loadWordle();
      setWordle((_) => wordle);
      setStartTime((_) => checkpointDate());
      setCandidates(wordle.answers); // hint pool: possible answers only, not every allowed guess
    }
    helper();
  }, []);
  /**
   * The single path for every status-bar message (rejected guesses, penalty box, battle messages,
   * submit failures). Penalties always count; what is coalesced is only the visible part: the same
   * message reported again within REPEAT_MS doesn't re-flash or re-shake. "" clears the bar.
   */
  function report(
    text: string,
    { penalty = 0, shake: shakeRow = false, record = true }: {
      penalty?: number;
      shake?: boolean;
      record?: boolean;
    } = {},
  ) {
    if (penalty) {
      setPenalties((p) => p + penalty);
      battle?.broadcastPenalty?.(penalty);
    }
    if (text && record) {
      addPlayback({ e: { m: text, p: penalty } });
    }
    const now = performance.now();
    const repeat = !!text && text === lastReport.current.text &&
      now - lastReport.current.at < REPEAT_MS;
    lastReport.current = { text, at: now };
    if (repeat) return;
    setNotice((n) => ({ text, id: n.id + 1 }));
    if (shakeRow) {
      const row = previousWordsRef.current.length;
      setShake((s) => ({ n: s.n + 1, row }));
    }
  }
  useEffect(() => {
    if (!wordle) {
      return;
    }
    const interval = setInterval(() => {
      setTicks((s) => s + 1);
      if (battle) {
        setPenalties((p) => Math.max(0, p - 1));
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [wordle]);
  const keyboardLookup = useMemo(() => {
    const keyboardLookup: Record<string, Scoring> = {};
    previousWords.forEach((w) =>
      w.forEach(({ letter, score }) => {
        const previous = keyboardLookup[letter];
        switch (score) {
          case Scoring.orange:
            if (previous === Scoring.green) {
              return;
            }
            break;
          case Scoring.gray:
            if ([Scoring.green, Scoring.orange].includes(previous)) {
              return;
            }
        }
        keyboardLookup[letter] = score;
      })
    );
    return keyboardLookup;
  }, [previousWords]);
  function onKeyDown(
    key: string,
    superPressed?: boolean,
  ) {
    if (won || doneRef.current) {
      return;
    }
    if (!wordle) {
      return;
    }
    if (key === "BACKSPACE") {
      setCurrentWord((w) => superPressed ? "" : w.slice(0, w.length - 1));
      return;
    }
    if (key === "ENTER") {
      scoreWord();
      return;
    }
    if ("ABCDEFGHIJKLMNOPQRSTUVWXYZ -".includes(key)) {
      setCurrentWord((w) => w.slice(0, 4) + key);
    }
  }
  function onKeyDownWrapper(event: KeyboardEvent) {
    if (
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement
    ) {
      return;
    }
    if (event.metaKey && event.key.toUpperCase() !== "BACKSPACE") {
      return;
    }
    event.preventDefault();
    const key = event.key.toUpperCase();
    // A held Enter auto-repeats: one press is one guess.
    if (key === "ENTER" && event.repeat) return;
    return onKeyDown(key, event.shiftKey || event.metaKey);
  }
  useEffect(() => {
    if (!wordle) {
      return;
    }
    self.addEventListener("keydown", onKeyDownWrapper);

    return () => self.removeEventListener("keydown", onKeyDownWrapper);
  }, [wordle, onKeyDownWrapper]);
  useEffect(() => {
    if (won && battle) {
      setPenalties(0);
    }
    if (!won || isPractice || battle) {
      return;
    }
    const args: Finished = finishedRef.current ?? {
      p_time: totalSeconds,
      p_penalty: penalties,
      p_word: word,
      p_playback: playback,
      p_paste: previousWords.map((w) =>
        w.map(({ score }) => ["🟩", "🟨", "⬜"][score]).join("")
      ).join("\n"),
    };
    if (challenge_id === undefined && !finishedRef.current) {
      finishedRef.current = args;
      finishProgress(word, startingWord, { penalty: penalties, history: previousWords, league }, args);
    }
    // A dropped connection must never cost the result: keep resending the same frozen submit
    // until the server answers. If an earlier attempt did land and only its answer was lost,
    // the retry's "already played" means it went through.
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let waiting = false; // a retry is scheduled (not in flight)
    const retryNow = () => {
      if (waiting && !stopped) { waiting = false; clearTimeout(timer); void send(); }
    };
    addEventListener("online", retryNow);
    const done = () => removeEventListener("online", retryNow);
    async function send() {
      const first = attempt++ === 0;
      try {
        const res = await (challenge_id !== undefined
          ? rpc<{ pending_challenges: number }>("submit_challenge", { p_challenge_id: challenge_id, ...args })
          : rpc<void>("submit_daily", args, { league }).then(() => undefined));
        succeeded(res);
      } catch (e) {
        const err = e as Error & { code?: string };
        const already = /already played|duplicate/i.test(err.message);
        if (already && !first) return succeeded(undefined);
        if (!already && ["network", "timeout", "unloading"].includes(err.code ?? "")) {
          if (stopped) return;
          setSubmitFailed(true);
          report("No connection. Your time is saved, retrying…", { record: false });
          waiting = true;
          timer = setTimeout(retryNow, Math.min(2000 * 2 ** (attempt - 1), 30_000));
          return;
        }
        done();
        setSubmitFailed(true);
        report(already ? "You already played today" : "An error occurred, play again", { record: false });
      }
    }
    function succeeded(res: { pending_challenges: number } | undefined) {
      done();
      if (stopped) return;
      if (attempt > 1) {
        setSubmitFailed(false);
        report("");
      }
      // Pages prefetched before the submit (e.g. today's stats) still hide pastes/playbacks.
      clearPrefetch();
      if (challenge_id === undefined) {
        clearProgress();
        patchSession({ played_today: true, started_today: false });
        // In other leagues too? Offer their daily games right here.
        if (getSession().leagues.length > 1) {
          rpc<ToPlay[]>("leagues_page").then(
            (rows) => { if (!stopped) setToPlay(rows.filter((r) => !r.played && r.id !== league)); },
            () => {},
          );
        }
      }
      if (res) patchSession({ pending_challenges: res.pending_challenges });
      flushPush();
    }
    void send();
    return () => {
      stopped = true;
      clearTimeout(timer);
      done();
    };
  }, [won]);
  const [submitFailed, setSubmitFailed] = useState(false);
  /** Daily games still to play today in the player's other leagues (filled once this one is submitted). */
  const [toPlay, setToPlay] = useState<ToPlay[]>([]);
  const activePenalties = useMemo(() => {
    if (!battle?.penaltiesMap) return [];
    const now = Date.now();
    return Object.entries(battle.penaltiesMap)
      .map(([playerName, endsAt]) => ({
        player: playerName,
        remaining: Math.max(0, Math.ceil((endsAt - now) / 1000)),
      }))
      .filter((p) => p.remaining > 0)
      .sort((a, b) => b.remaining - a.remaining);
  }, [battle?.penaltiesMap, ticks]);
  const activeRow = previousWords.length;
  const activeCol = currentWord.length;
  function keyColor(c: string): string {
    return scoreColor(keyboardLookup[c]) ?? "#d3d6da";
  }
  function scoreWord() {
    if (!wordle || doneRef.current) {
      return;
    }
    const currentWord = currentWordRef.current;
    const previousWords = previousWordsRef.current;
    // An empty row has nothing to submit. It is almost always a second Enter/tap landing right
    // after a guess (a rejected one clears the row), which used to flash "Need 5 letters" and
    // shake again on top of the real message.
    if (!currentWord) {
      return;
    }
    if (battle && penalties > 0) {
      report("You're still in the penalty box!", { record: false });
      return;
    }
    // The same word again is a retry (a tap repeated after a dropped connection), never a new
    // guess: the first one already counts.
    if (previousWords.some((w) => w.map((x) => x.letter).join("") === currentWord)) {
      setCurrentWord("");
      report("Already guessed", { record: false });
      return;
    }
    const wordScore = wordScorer({ wordle, currentWord, previousWords, word });
    if (wordScore instanceof Array) {
      if (battle) {
        const isWin = currentWord === word;
        battle.broadcastMove?.(wordScore, currentWord, isWin);
      }
      setPreviousWords((s) => [...s, wordScore]);
      if (currentWord === word) {
        doneRef.current = true;
        setWon(new Date());
        return;
      }
      setCurrentWord("");
      return;
    }
    setCurrentWord("");
    report(wordScore.error, { penalty: wordScore.penalty, shake: true });
  }
  const totalSeconds = penalties +
    ((won ?? new Date()).getTime() - startTime.getTime()) / 1000;
  const numRows = Math.max(6, previousWords.length + (won ? 0 : 1));
  // Challenge: once the time to beat has passed, the player chooses to see the answer (it is
  // filled in and scored, logging their time) or to keep playing and solve it themselves.
  const behind = !won && !!challenge_id && !!winnersTime && totalSeconds > winnersTime;
  const [revealed, setRevealed] = useState(false);
  const [keepPlaying, setKeepPlaying] = useState(false);
  // The moment the time to beat runs out, the whole board shakes once (and the phone buzzes where
  // supported), a strong cue that the round is lost before the player decides to reveal or keep going.
  const [timeUpShake, setTimeUpShake] = useState(false);
  const timeUpShown = useRef(false);
  useEffect(() => {
    if (!behind || timeUpShown.current) return;
    timeUpShown.current = true;
    setTimeUpShake(true);
    try {
      navigator.vibrate?.([120, 60, 120]);
    } catch { /* not supported */ }
    const t = setTimeout(() => setTimeUpShake(false), 700);
    return () => {
      clearTimeout(t);
      setTimeUpShake(false);
    };
  }, [behind]);
  useEffect(() => {
    if (revealed && !won) setCurrentWord(word);
  }, [revealed]);
  useEffect(() => {
    if (revealed && !won && currentWord === word) scoreWord();
  }, [currentWord, revealed]);
  return (
    <>
      <div
        class="w-full flex flex-col h-full max-w-6xl flex-grow-1 text-center text-lg"
        style={{ touchAction: "manipulation" }}
      >
        <div class="m-1 h-8 flex place-content-evenly">
          {battle && (
            <>
              <button
                class="p-2 font-bold hover:bg-gray-200 rounded border-2 border-black flex items-center justify-center"
                onClick={async () => {
                  if (navigator.share) {
                    await navigator.share({
                      title: "Battle Me on Reidle!",
                      url: window.location.href,
                    });
                    return;
                  }
                  navigator.clipboard.writeText(window.location.href).then(
                    () => {
                      alert(
                        "Copied battle link to clipboard, now share link with friends!",
                      );
                    },
                  )
                    .catch((e) => {
                      console.error(e);
                      alert("something went wrong");
                    });
                }}
              >
                <svg
                  class="h-6 w-6"
                  fill="currentColor"
                  viewBox="0 0 20 20"
                  xmlns="http://www.w3.org/2000/svg"
                  aria-hidden="true"
                >
                  <path d="M13 4.5a2.5 2.5 0 11.702 1.737L6.97 9.604a2.518 2.518 0 010 .792l6.733 3.367a2.5 2.5 0 11-.671 1.341l-6.733-3.367a2.5 2.5 0 110-3.475l6.733-3.366A2.52 2.52 0 0113 4.5z" />
                </svg>
              </button>
              <button
                class="p-2 hover:bg-gray-200 rounded border-2 border-black flex items-center justify-center"
                style={{
                  borderColor: showUsers ? "blue" : "black",
                  fontWeight: showUsers ? "normal" : "bold",
                }}
                onClick={() => setShowUsers((x) => !x)}
              >
                <svg
                  class="h-6 w-6"
                  fill="currentColor"
                  viewBox="0 0 20 20"
                  xmlns="http://www.w3.org/2000/svg"
                  aria-hidden="true"
                >
                  <path d="M7 8a3 3 0 100-6 3 3 0 000 6zM14.5 9a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM1.615 16.428a1.224 1.224 0 01-.569-1.175 6.002 6.002 0 0111.908 0c.058.467-.172.92-.57 1.174A9.953 9.953 0 017 18a9.953 9.953 0 01-5.385-1.572zM14.5 16h-.106c.07-.297.088-.611.048-.933a7.47 7.47 0 00-1.588-3.755 4.502 4.502 0 015.874 2.636.818.818 0 01-.36.98A7.465 7.465 0 0114.5 16z" />
                </svg>
                <span class="px-2">
                  {showUsers
                    ? (battle.users ? [...battle.users].sort().join(", ") : "")
                    : (battle.users?.length ?? 0)}
                </span>
              </button>
              <div class="relative inline-block">
                <button
                  type="button"
                  class={`p-2 rounded border-2 flex items-center justify-center font-bold text-xs sm:text-sm transition-colors ${
                    activePenalties.length > 0
                      ? "border-red-600 bg-red-100 text-red-700 animate-pulse hover:bg-red-200"
                      : "border-black hover:bg-gray-200"
                  }`}
                  onClick={() => setShowPenaltyBox((s) => !s)}
                  title="Click to view penalty box"
                >
                  <span>🛑</span>
                  <span class="ml-1">
                    {activePenalties.length > 0
                      ? `${activePenalties.length} in box`
                      : "Box"}
                  </span>
                </button>
                {showPenaltyBox && (
                  <div class="absolute top-full left-0 mt-2 z-50 w-56 p-3 bg-white rounded-lg shadow-2xl border-2 border-red-500 text-xs sm:text-sm">
                    <div class="font-bold text-red-700 border-b border-red-200 pb-1.5 flex justify-between items-center">
                      <span class="flex items-center gap-1">🛑 Penalty Box</span>
                      <button
                        type="button"
                        class="text-gray-400 hover:text-black font-bold text-sm px-1"
                        onClick={() => setShowPenaltyBox(false)}
                      >
                        ✕
                      </button>
                    </div>
                    {activePenalties.length === 0 ? (
                      <div class="py-3 text-gray-500 italic text-center">
                        Nobody is in the penalty box
                      </div>
                    ) : (
                      <div class="divide-y divide-gray-100 py-1.5 max-h-48 overflow-y-auto">
                        {activePenalties.map(({ player, remaining }) => (
                          <div class="py-1.5 flex justify-between items-center" key={player}>
                            <span class="font-semibold truncate max-w-[130px]">
                              {player === name ? `${player} (You)` : player}
                            </span>
                            <span class="text-red-600 font-mono font-bold bg-red-50 border border-red-200 px-2 py-0.5 rounded">
                              {remaining}s
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
              <button
                type="button"
                class="p-2 hover:bg-gray-200 rounded border-2 border-black flex items-center justify-center font-bold text-xs sm:text-sm"
                onClick={() => setShowLeaderboard((s) => !s)}
                title="View Leaderboard & History"
              >
                <span>🏆</span>
                <span class="ml-1 hidden sm:inline">Scores</span>
              </button>
              {battle.sendMessage && (
                <PartyChatInput onSendMessage={battle.sendMessage} />
              )}
            </>
          )}
          {!won && wordle
            ? (
              <div>
                {winner && challenge_id !== undefined && (
                  <span class="pr-2 font-bold">{winner}</span>
                )}
                <TimerText
                  seconds={challenge_id && winnersTime
                    ? Math.max(0, winnersTime - totalSeconds)
                    : totalSeconds}
                  class={"mx-2 text-gray " +
                    (challenge_id && winnersTime &&
                        (winnersTime - totalSeconds) < 10
                      ? "text-red-800 animate-pulse font-bold"
                      : "")}
                />
              </div>
            )
            : <div />}
          {penalties
            ? (
              <TimerText
                seconds={penalties}
                class="mx-2 text-red-400"
              />
            )
            : <div />}
          {(!challenge_id && winnersTime && winnersTime > 0)
            ? (
              <div>
                {winner && (
                  <span class="pr-2 text-green-400 font-bold">{winner}</span>
                )}
                <TimerText
                  seconds={winnersTime}
                  class="mx-2 text-green-400"
                />
              </div>
            )
            : <div />}
          {isPractice && !won
            ? (
              <button
                type="button"
                aria-label={enableHelp ? "Insert a possible answer" : "Show hint"}
                title={enableHelp
                  ? "Tap to fill in a possible answer; tap again for the next one"
                  : "How many answers are still possible?"}
                class={"inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-semibold shadow-sm ring-1 transition active:scale-95 select-none " +
                  (enableHelp
                    ? "bg-amber-100 text-amber-900 ring-amber-300 hover:bg-amber-200"
                    : "bg-white text-gray-700 ring-gray-300 hover:bg-gray-50")}
                onClick={() => {
                  if (!enableHelp) {
                    setEnableHelp(true);
                    return;
                  }
                  setCurrentWord(nextHint());
                }}
              >
                <LightbulbIcon />
                {!enableHelp
                  ? "Hint"
                  : hintCycle.current &&
                      hintCycle.current.inserted === currentWord
                  ? `${hintCycle.current.i + 1}/${hintCycle.current.list.length}`
                  : `${doubleCandidates.length} left`}
              </button>
            )
            : undefined}
        </div>
        <ErrorBar
          isPractice={isPractice}
          battleCallback={battle
            ? () => {
              rpc<BattleState>("battle_restart", { p_id: battle.battle_id }).then((newState) => {
                  if (newState) battle.broadcastRestart?.(newState);
                }).catch(() => {});
            }
            : undefined}
          wordle={wordle}
          winTime={won ? totalSeconds : null}
          error={battle && won ? (battle.state.message || (battle.state.last_player ? `${battle.state.last_player} Won` : "Game Over")) : notice.text}
          errorId={notice.id}
          submitFailed={submitFailed}
          challenge_id={challenge_id}
          lost={!!challenge_id && !!winnersTime && (totalSeconds > winnersTime)}
          leader={winner}
          revealed={revealed}
          onReveal={behind ? () => setRevealed(true) : undefined}
          keepPlaying={keepPlaying}
          onKeepPlaying={() => setKeepPlaying(true)}
        />
        {won && !submitFailed && toPlay.length > 0 && <StillToPlay leagues={toPlay} />}
        {/* The board area is a size container between the status bar and the keyboard: the grid is
            always sized to FIT it (6 rows reserved from the start), so the board can never run under
            the keyboard. The width is always the 6-row width; 7..10+ rows only shrink the cells'
            height, so a long game doesn't make the board narrower. */}
        <div
          class="flex justify-center items-center flex-grow min-h-0 overflow-hidden m-2 p-2 font-bold text-center"
          style={{ containerType: "size" }}
        >
          <div
            data-testid="board"
            class={"relative" + (timeUpShake ? " board-time-up" : "")}
            style={{
              "--w": "min(100cqw, calc(100cqh * 5 / 6), 20.8rem)",
              "--h": `min(100cqh, calc(var(--w) * ${numRows} / 5))`,
              width: "var(--w)",
              height: "var(--h)",
              // letters fit the shorter of the cell's width and its (possibly squished) height
              fontSize: `calc(min(var(--w), var(--h) * 5 / ${numRows}) * 0.13)`,
            } as Record<string, string>}
          >
            <div class="absolute bottom-[50%] right-[50%] h-full w-full">
              {won &&
                  (!challenge_id || !winnersTime || totalSeconds < winnersTime)
                ? <Confetti />
                : null}
            </div>
            <div
              class="grid gap-1 box-border h-full w-full"
              style={`grid-template-rows: repeat(${numRows}, minmax(0, 1fr))`}
            >
              {[...Array(numRows).keys()].filter(
                (_) => wordle,
              )
                .filter((
                  i,
                ) => i < previousWords.length || !won)
                .map((row) => (
                  <div
                    class={"grid grid-cols-5 gap-1 min-h-0" +
                      (row === shake.row && row === activeRow ? " row-shake" : "")}
                    key={row === shake.row ? `${row}-${shake.n}` : row}
                  >
                    {[0, 1, 2, 3, 4].map((column) => (
                      <div
                        class={"border-solid border-2 box-border flex items-center justify-center min-h-0 min-w-0 overflow-hidden leading-none" +
                          (row === activeRow && column < activeCol
                            ? " tile-pop"
                            : row === previousWords.length - 1
                            ? won ? " tile-win" : " tile-reveal"
                            : "")}
                        style={{
                          "--i": column,
                          borderColor: row < previousWords.length
                            ? "transparent"
                            : row === activeRow && column < activeCol
                            ? "var(--tile-typed, #878a8c)"
                            : "var(--tile-empty, #d3d6da)",
                          backgroundColor: row < previousWords.length
                            ? scoreColor(previousWords[row][column].score)
                            : null,
                          color: row < previousWords.length ? "white" : null,
                        }}
                        key={column}
                      >
                        {row === activeRow && column < activeCol
                          ? currentWord[column]
                          : row < previousWords.length
                          ? previousWords[row][column].letter
                          : null}
                      </div>
                    ))}
                  </div>
                ))}
            </div>
          </div>
        </div>
        <div class="m-1">
          <div
            data-testid="keyboard"
            class="mx-auto max-w-xl h-[calc(min(25vh,12rem))] grid grid-rows-3 gap-1 text-2xl select-none"
            style={{ width: "inherit" }}
          >
            {"QWERTYUIOP,ASDFGHJKL,↵ZXCVBNM␡".split(",").map((row) => (
              <div
                class="touch-manipulation grid gap-1"
                style={{ gridTemplateColumns: `repeat(${row.length}, minmax(0, 1fr))` }}
              >
                {row.split("").map((c) => (
                  <button
                    class="key rounded-lg cursor-pointer font-bold"
                    style={{
                      // unused keys follow the theme (src/dark.css); scored keys keep their colours
                      color: keyColor(c) === "#d3d6da" ? "var(--key-text, black)" : "white",
                      backgroundColor: keyColor(c) === "#d3d6da" ? "var(--key, #d3d6da)" : keyColor(c),
                      webkitTapHighlightColor: "rgba(0,0,0,.3)",
                      outline: "none",
                    }}
                    key={c}
                    onPointerDown={() =>
                      onKeyDown(
                        c === "↵"
                          ? "ENTER"
                          : c === "␡"
                          ? "BACKSPACE"
                          : c.toUpperCase(),
                      )}
                  >
                    {c === "␡"
                      ? (
                        <svg
                          class="p-1 m-auto"
                          style={{ maxWidth: "35px" }}
                          fill="currentColor"
                          viewBox="0 0 20 20"
                          xmlns="http://www.w3.org/2000/svg"
                          aria-hidden="true"
                        >
                          <path
                            clipRule="evenodd"
                            fillRule="evenodd"
                            d="M7.22 3.22A.75.75 0 017.75 3h9A2.25 2.25 0 0119 5.25v9.5A2.25 2.25 0 0116.75 17h-9a.75.75 0 01-.53-.22L.97 10.53a.75.75 0 010-1.06l6.25-6.25zm3.06 4a.75.75 0 10-1.06 1.06L10.94 10l-1.72 1.72a.75.75 0 101.06 1.06L12 11.06l1.72 1.72a.75.75 0 101.06-1.06L13.06 10l1.72-1.72a.75.75 0 00-1.06-1.06L12 8.94l-1.72-1.72z"
                          />
                        </svg>
                      )
                      : c === "↵"
                      ? (
                        <svg
                          class="p-1 m-auto"
                          style={{ maxWidth: "35px" }}
                          fill="currentColor"
                          viewBox="0 0 1200 1200"
                          xmlns="http://www.w3.org/2000/svg"
                          aria-hidden="true"
                        >
                          <path d="M808.969,133.929v257.06H942.94v267.899H417.981V508.763L0,787.417
                     l417.982,278.654V915.946h524.959H1200V658.888V390.988v-257.06H942.941H808.969L808.969,133.929z" />
                        </svg>
                      )
                      : c}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
        {battle && (
          <PartyChatToast
            toast={battle.currentToast ?? null}
            onDismiss={() => battle.dismissToast?.()}
          />
        )}
        {battle && showLeaderboard && (
          <div class="fixed inset-0 bg-[#000]/60 backdrop-blur-sm z-50 flex items-center justify-center p-3">
            <div class="bg-white rounded-xl shadow-2xl border-2 border-black max-w-md w-full p-4 max-h-[90vh] flex flex-col overflow-hidden">
              <div class="flex justify-between items-center border-b pb-2">
                <h3 class="text-lg font-bold flex items-center gap-1.5">
                  <span>🏆</span>
                  <span>Battle Leaderboard</span>
                  {battle.state?.round && (
                    <span class="text-xs bg-purple-100 text-purple-800 font-semibold px-2 py-0.5 rounded-full border border-purple-300">
                      Round {battle.state.round}
                    </span>
                  )}
                </h3>
                <button
                  type="button"
                  class="p-1 text-gray-500 hover:text-black font-bold text-lg leading-none"
                  onClick={() => setShowLeaderboard(false)}
                >
                  ✕
                </button>
              </div>

              {won && (
                <div class="my-2 p-3 bg-green-50 border border-green-300 rounded-lg text-center">
                  <div class="text-xs uppercase tracking-wide font-bold text-green-700">
                    Round Complete!
                  </div>
                  <div class="text-xl font-black text-green-800 mt-0.5">
                    🎉 {battle.state?.last_player || name} Won!
                  </div>
                  <div class="text-xs text-green-600 mt-1">
                    Answer: <span class="font-bold tracking-widest uppercase">{word}</span>
                  </div>
                </div>
              )}

              <div class="flex-grow overflow-y-auto my-2 space-y-4 pr-1">
                <div>
                  <h4 class="text-xs uppercase font-bold text-gray-500 mb-1.5 tracking-wider">
                    Wins Leaderboard
                  </h4>
                  {Object.keys(battle.state?.leaderboard ?? {}).length === 0 ? (
                    <div class="text-xs text-gray-400 italic py-1">
                      No completed rounds yet in this session.
                    </div>
                  ) : (
                    <div class="border rounded-lg overflow-hidden">
                      <table class="w-full text-xs sm:text-sm">
                        <thead class="bg-gray-100 text-gray-600 uppercase text-[10px] font-semibold border-b">
                          <tr>
                            <th class="py-1.5 px-3 text-left">Rank</th>
                            <th class="py-1.5 px-3 text-left">Player</th>
                            <th class="py-1.5 px-3 text-right">Wins</th>
                          </tr>
                        </thead>
                        <tbody class="divide-y divide-gray-100">
                          {Object.entries(battle.state?.leaderboard ?? {})
                            .sort(([, a], [, b]) => b - a)
                            .map(([playerName, wins], idx) => {
                              const medal = idx === 0 ? "🥇" : idx === 1 ? "🥈" : idx === 2 ? "🥉" : `${idx + 1}.`;
                              const isMe = playerName === name;
                              return (
                                <tr key={playerName} class={isMe ? "bg-amber-50/50 font-bold" : ""}>
                                  <td class="py-1.5 px-3">{medal}</td>
                                  <td class="py-1.5 px-3 truncate max-w-[150px]">
                                    {playerName} {isMe ? "(You)" : ""}
                                  </td>
                                  <td class="py-1.5 px-3 text-right font-mono font-bold text-amber-700">
                                    {wins}
                                  </td>
                                </tr>
                              );
                            })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                <div>
                  <h4 class="text-xs uppercase font-bold text-gray-500 mb-1.5 tracking-wider">
                    Battle History
                  </h4>
                  {(battle.state?.battle_history ?? []).length === 0 ? (
                    <div class="text-xs text-gray-400 italic py-1">
                      History resets when all players leave the room.
                    </div>
                  ) : (
                    <div class="border rounded-lg overflow-hidden max-h-44 overflow-y-auto">
                      <table class="w-full text-xs">
                        <thead class="bg-gray-100 text-gray-600 uppercase text-[10px] font-semibold border-b sticky top-0">
                          <tr>
                            <th class="py-1.5 px-2.5 text-left">Round</th>
                            <th class="py-1.5 px-2.5 text-left">Word</th>
                            <th class="py-1.5 px-2.5 text-left">Winner</th>
                            <th class="py-1.5 px-2.5 text-right">Guesses</th>
                          </tr>
                        </thead>
                        <tbody class="divide-y divide-gray-100">
                          {[...(battle.state?.battle_history ?? [])].reverse().map((h) => (
                            <tr key={`${h.round}-${h.completed_at}`}>
                              <td class="py-1.5 px-2.5 font-medium">#{h.round}</td>
                              <td class="py-1.5 px-2.5 font-mono font-bold uppercase text-purple-700">
                                {h.word}
                              </td>
                              <td class="py-1.5 px-2.5 truncate max-w-[100px] font-semibold">
                                {h.winner}
                              </td>
                              <td class="py-1.5 px-2.5 text-right font-mono text-gray-600">
                                {h.guesses}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>

              <div class="pt-2 border-t flex gap-2">
                <button
                  type="button"
                  class="flex-1 py-2 px-3 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded-lg transition-colors shadow flex items-center justify-center gap-1.5 text-sm"
                  onClick={() => {
                    setShowLeaderboard(false);
                    rpc<BattleState>("battle_restart", { p_id: battle.battle_id }).then((newState) => {
                  if (newState) battle.broadcastRestart?.(newState);
                }).catch(() => {});
                  }}
                >
                  <span>⚔️</span>
                  <span>Next Battle</span>
                </button>
                <button
                  type="button"
                  class="py-2 px-4 border-2 border-black hover:bg-gray-100 font-bold rounded-lg text-sm transition-colors"
                  onClick={() => setShowLeaderboard(false)}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

function LightbulbIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      class="h-4 w-4"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M9 18h6" />
      <path d="M10 22h4" />
      <path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.1V17h6v-.2c0-.8.4-1.6 1-2.1A7 7 0 0 0 12 2z" />
    </svg>
  );
}

type ToPlay = { id: number; name: string; played: boolean; started?: boolean };

/** After a daily game: the other leagues' daily games still waiting today, one tap each. */
function StillToPlay({ leagues }: { leagues: ToPlay[] }) {
  const shown = leagues.slice(0, 3);
  const more = leagues.length - shown.length;
  return (
    <div data-testid="still-to-play" class="flex flex-wrap items-center justify-center gap-2 px-2 pb-1 text-sm">
      <span class="text-gray-500">Still to play today:</span>
      {shown.map((r) => (
        <button
          type="button"
          class="inline-flex max-w-[12rem] items-center rounded-full bg-gradient-to-r from-pink-500 to-pink-600 px-3 py-1 font-semibold text-white shadow-sm active:scale-95"
          aria-label={`${r.started ? "Resume" : "Play"} ${r.name}`}
          onClick={async () => {
            await switchLeague(r.id);
            await navigate("/play");
          }}
        >
          <span class="truncate">{r.started ? "Resume" : "▶"} {r.name}</span>
        </button>
      ))}
      {more > 0 && <a href="/leagues" class="text-gray-500 underline">+{more} more</a>}
    </div>
  );
}
