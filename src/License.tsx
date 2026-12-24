// ---------------------------------------------------------------------------
// Android: 15 days free, then one purchase on Google Play for lifetime use.
// Copied from Bear in Mind (bear-in-mind/src/main.js) and
// app_related/android/google_app_billing_models.txt, FREE TRIAL + ONE-TIME
// UNLOCK ON ANDROID. The trial start lives on the EERIE Worker, keyed by a hash
// of the phone's Android ID (licensing.rs says how). A Remote subscription
// does not unlock the app; it only adds Remote. None of this runs off Android.
// ---------------------------------------------------------------------------
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, Send, X } from "lucide-react";

// The AppGallery build (SIDEWIRE_STORE=huawei) says so before the page loads
// (licensing.rs, mod huawei). The dev preview takes "huawei" in
// localStorage sidewire_dev_store.
let devStore = "";
try { devStore = localStorage.getItem("sidewire_dev_store") || ""; } catch {}
export const IS_HUAWEI = (window as any).__SW_STORE__ === "huawei" || (import.meta.env.DEV && devStore === "huawei");
// The Amazon Appstore build (Fire tablets), also 7 days.
export const IS_AMAZON = (window as any).__SW_STORE__ === "amazon" || (import.meta.env.DEV && devStore === "amazon");
const STORE_NAME = IS_HUAWEI ? "AppGallery" : IS_AMAZON ? "the Amazon Appstore" : "Google Play";

// 15, not 7: Google's closed test runs 14 days, and a 7-day trial would lock the
// testers out halfway through it. AppGallery has no such test: 7.
const TRIAL_DAYS = IS_HUAWEI || IS_AMAZON ? 7 : 15; // MUST match TRIAL_MS in licensing.rs
const DAY_MS = 86400000;
const APP_NAME = "SideWire";
// What stops when the trial ends, in the user's words: exactly what the
// backend gate (gate() in lib.rs) refuses.
const STOPS = "sending messages and files";
const BENEFITS = [
  "Notes and files between devices",
  "Rooms over your own Wi-Fi",
  "Preview images and save chats",
  "No account, no ads, no tracking",
];

// The same strings are defined in licensing.rs; keep the two identical.
export const STORE_UNREACHABLE = `Can't connect to ${STORE_NAME}. Check your internet connection and try again.`;
const NOT_STORE_BUILD = "Purchases only work in the Google Play version of SideWire.";
const TRIAL_ENDED = "Your free trial has ended. Buy SideWire to keep using it.";
const CANCEL_NOTE = "Purchase canceled.";
const PENDING_TEXT = `Your purchase is waiting for ${STORE_NAME}`;

// Shows the screens without Play, e.g. on Windows. In the console:
//   localStorage.setItem("sidewire_dev_license", "start")   (or "trial",
//   "expired", "owned", "setup"), then reload. Never the real gate.
let devLicense = "";
try { devLicense = localStorage.getItem("sidewire_dev_license") || ""; } catch {}
const storeBuild = /Android/i.test(navigator.userAgent) || !!devLicense;

export type LicenseCard = "" | "start" | "paywall" | "offer";
type Status = { owned: boolean; pending: boolean; trialStartMs: number; nowMs: number; storeReady: boolean; setup: boolean };
type Msg = { text: string; note: boolean; at: number };

function isUserCancel(e: unknown) { return /cancel/i.test(String(e || "")); }

// Play's own messages are not written for people. Only the app's own strings
// are shown as they are.
function friendlyStoreError(e: unknown) {
  const s = String(e || "").replace(/^Error:\s*/, "");
  if ([STORE_UNREACHABLE, NOT_STORE_BUILD, TRIAL_ENDED].includes(s)) return s;
  if (/not ready|connect|network|unavailable|product not found|HMS Core/i.test(s)) return STORE_UNREACHABLE;
  return "The purchase did not go through. Try again.";
}

export function useLicense() {
  const [owned, setOwned] = useState(!storeBuild);
  const [pending, setPending] = useState(false);
  const [trialStartMs, setTrialStartMs] = useState(0);
  // Nothing is drawn until the first answer is in, so the start screen never
  // flashes up for someone who has already bought the app.
  const [known, setKnown] = useState(!storeBuild);
  // Play answered that the unlock does not exist yet (before it is created in
  // Play Console). The one state that leaves the app open, and only in a test
  // build: the Play build judges that answer like offline, since a re-signed
  // copy gets it too (licensing.rs, evaluate).
  const [setupPhase, setSetupPhase] = useState(false);
  // The Worker's clock minus the phone's, from the last answer (offline: the
  // latest time ever seen). The days left count on that, so setting the
  // phone's clock back buys nothing.
  const [clockOffset, setClockOffset] = useState(0);
  const [price, setPrice] = useState("");
  const [busy, setBusy] = useState(false);
  const [offerOpen, setOfferOpen] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [, setTick] = useState(0);
  // True once Play (and the Worker) have answered this launch, so the start-up
  // retries can stop.
  const playAnswered = useRef(false);
  // The buy popup opens by itself once per launch, until the app is bought.
  const launchOfferShown = useRef(false);
  const knownRef = useRef(known);
  const ownedRef = useRef(owned);
  const priceRef = useRef("");

  const trialEndsAt = trialStartMs + TRIAL_DAYS * DAY_MS;
  const trialNow = Date.now() + clockOffset;
  let card: LicenseCard = "";
  if (storeBuild && known && !owned) {
    if (setupPhase) {
      // Open: the unlock does not exist yet.
    } else if (trialStartMs === 0) {
      card = "start";
    } else if (trialNow >= trialEndsAt) {
      card = "paywall";
    }
    if (!card && offerOpen) card = "offer";
  }
  const daysLeft = !setupPhase && trialStartMs > 0 && trialNow < trialEndsAt ? Math.max(1, Math.ceil((trialEndsAt - trialNow) / DAY_MS)) : 0;

  // The popup closes for good once a page with no way out (or nothing) takes
  // its place, so it does not come back after "Start Free Trial".
  useEffect(() => { if (offerOpen && card !== "offer") setOfferOpen(false); }, [card, offerOpen]);
  // A message belongs to the page it was said on; a page that changes by
  // itself (the trial ending) starts clean.
  useEffect(() => { setMsg(m => (m && Date.now() - m.at > 800 ? null : m)); }, [card]);
  // Said with no page up (a restore that unlocked): a short note, then gone.
  useEffect(() => {
    if (!msg || card) return;
    const id = window.setTimeout(() => setMsg(null), 2600);
    return () => window.clearTimeout(id);
  }, [msg, card]);

  const say = (text: string, note: boolean) => setMsg({ text, note, at: Date.now() });

  const refresh = useCallback(async () => {
    if (!storeBuild || devLicense) return;
    try {
      const s = await invoke<Status>("iap_status");
      playAnswered.current = !!s.storeReady || !!s.setup;
      setSetupPhase(!!s.setup);
      // Offline these are the last answers kept on the phone, judged the same
      // way as fresh ones.
      ownedRef.current = !s.setup && !!s.owned;
      setOwned(ownedRef.current);
      setPending(!!s.pending);
      setTrialStartMs(s.trialStartMs || 0);
      if (s.nowMs) setClockOffset(s.nowMs - Date.now());
      knownRef.current = true;
      setKnown(true);
      if (s.storeReady && !priceRef.current) {
        priceRef.current = await invoke<string>("iap_price").catch(() => "");
        setPrice(priceRef.current);
      }
    } catch {
      // Keep what was known; the next look tries again.
    }
    // Once per launch, the first time the answer is in: the buy popup, unless
    // the app is bought or a page that cannot be closed is already up.
    if (knownRef.current && !launchOfferShown.current) {
      launchOfferShown.current = true;
      if (!ownedRef.current) setOfferOpen(true);
    }
  }, []);

  useEffect(() => {
    if (!storeBuild) return;
    if (devLicense) {
      const o = devLicense === "owned";
      setSetupPhase(devLicense === "setup");
      setOwned(o);
      setTrialStartMs(devLicense === "trial" ? Date.now() - 2 * DAY_MS : devLicense === "expired" ? Date.now() - (TRIAL_DAYS + 1) * DAY_MS : 0);
      setPrice(devLicense === "setup" ? "" : "€1.99");
      setKnown(true);
      launchOfferShown.current = true;
      setOfferOpen(!o);
    } else {
      // Play's connection opens a moment after launch, so an early "no answer"
      // is tried again. The first answer, fresh or kept, is enough to draw.
      (async () => {
        for (const wait of [0, 2000, 6000]) {
          if (wait) await new Promise(r => setTimeout(r, wait));
          await refresh();
          if (playAnswered.current) break;
        }
      })();
    }
    // Coming back to the app (from Play's purchase sheet, or from anywhere)
    // looks again: that is where a pending purchase clears, and where a buy
    // that never answered (pending) frees its button.
    const onVisible = () => { if (document.visibilityState !== "visible") return; setBusy(false); refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    // The days left, and the moment the trial ends, without waiting for a
    // restart.
    const id = window.setInterval(() => setTick(t => t + 1), 60000);
    return () => { document.removeEventListener("visibilitychange", onVisible); window.clearInterval(id); };
  }, [refresh]);

  async function startTrial() {
    if (busy) return;
    setBusy(true);
    try {
      if (devLicense) setTrialStartMs(Date.now());
      else setTrialStartMs(await invoke<number>("iap_start_trial"));
    } catch (e) { say(friendlyStoreError(e), false); }
    setBusy(false);
  }

  async function buyUnlock() {
    if (busy) return;
    setBusy(true);
    try {
      const o = devLicense ? true : await invoke<boolean>("iap_buy");
      ownedRef.current = o;
      setOwned(o);
    } catch (e) {
      if (isUserCancel(e)) say(CANCEL_NOTE, true); else say(friendlyStoreError(e), false);
    }
    setBusy(false);
  }

  async function restoreUnlock() {
    if (busy) return;
    setBusy(true);
    try {
      // An error unless Play answered, so "owned" here is Play's word, never
      // the cache's.
      const o = devLicense ? devLicense === "owned" : await invoke<boolean>("iap_restore");
      ownedRef.current = o;
      setOwned(o);
      say(o ? "Purchase restored." : (IS_HUAWEI ? "No purchase found for this HUAWEI ID." : IS_AMAZON ? "No purchase found for this Amazon account." : "No purchase found for this Google account."), true);
    } catch (e) {
      if (isUserCancel(e)) say(CANCEL_NOTE, true); else say(STORE_UNREACHABLE, false);
    }
    setBusy(false);
  }

  const closeOffer = () => setOfferOpen(false);
  const openOffer = () => setOfferOpen(true);
  // "Buy SideWire" in the help links: only while there is something to buy and
  // no page is up.
  const canBuy = storeBuild && known && !owned && card === "";

  return { card, owned, pending, price, busy, daysLeft, msg, canBuy, refresh, startTrial, buyUnlock, restoreUnlock, closeOffer, openOffer };
}

export type License = ReturnType<typeof useLicense>;

// One full-screen page for all three. The start screen leads with "free" and
// shows how the trial runs; the price there is one line of small print, since
// nothing is being bought yet. Where something IS being bought (the ended
// trial and the offer) the price is the plan, large. Left out entirely when
// Play gave no price, never a placeholder.
export function LicenseOverlay({ lic }: { lic: License }) {
  const { card, price, busy, daysLeft, msg, pending } = lic;
  if (!card) return msg ? <div className="toast lic-toast"><Check size={16} /><span>{msg.text}</span></div> : null;

  const start = card === "start";
  const title = start
    ? `Try ${APP_NAME} free for ${TRIAL_DAYS} days`
    : card === "paywall"
      ? "Your free trial has ended"
      : daysLeft
        ? `${daysLeft} ${daysLeft === 1 ? "day" : "days"} left in your free trial`
        : `Buy ${APP_NAME}`;
  const text = start
    ? "Messages, files and local rooms included. No account, no card, no ads."
    : card === "paywall"
      ? `Unlock ${APP_NAME} to keep ${STOPS}. Your saved conversations are right where you left them.`
      : `Unlock it now and keep ${STOPS} for good.`;
  const main = start ? "Start Free Trial" : price ? `Unlock for ${price}` : `Buy ${APP_NAME}`;
  const line = msg ? msg : pending && (card === "paywall" || card === "offer") ? { text: `${PENDING_TEXT}.`, note: true } : null;

  return (
    <div className={`lic-overlay${card === "offer" ? " has-close" : ""}`} role="dialog" aria-modal="true" aria-labelledby="licTitle"
      onClick={e => { if (e.target === e.currentTarget && card === "offer") lic.closeOffer(); }}>
      <div className="lic-scroll">
        <div className="lic-inner">
          {/* The offer only: a cross, top left. The start screen and the ended trial have no way out. */}
          <div className="lic-bar">
            {card === "offer" && <button type="button" className="lic-close" onClick={lic.closeOffer} title="Not now" aria-label="Not now"><X size={20} /></button>}
          </div>
          <div className="lic-hero" aria-hidden="true"><Send size={44} /></div>
          <h3 className="lic-title" id="licTitle">{title}</h3>
          <p className="lic-text">{text}</p>
          <ul className="lic-benefits">{BENEFITS.map(b => <li key={b}>{b}</li>)}</ul>
          {start ? (
            <ol className="lic-timeline">
              <li className="now"><strong>Today</strong><span>Messages and files, free.</span></li>
              <li><strong>Day {TRIAL_DAYS}</strong><span>The free trial ends. Nothing is charged.</span></li>
              <li><strong>After that</strong><span>{price ? `${price} once` : "One payment"} to keep {STOPS}. Not a subscription.</span></li>
            </ol>
          ) : price ? (
            <div className="lic-price">
              <div className="lic-plan-words"><span className="lic-plan-name">Lifetime</span><span className="lic-plan-note">Pay once. Yours for good.</span></div>
              <strong>{price}</strong>
            </div>
          ) : null}
        </div>
      </div>
      {/* Pinned at the bottom. The message line has its own height, so a message never moves the button. */}
      <div className="lic-foot">
        <p className={`lic-msg${line?.note ? " note" : ""}`} aria-live="polite">{line?.text || ""}</p>
        <button type="button" className="lic-main" onClick={start ? lic.startTrial : lic.buyUnlock} disabled={busy}>{main}</button>
        <p className="lic-fine">{start ? "Nothing is charged automatically." : `One payment through ${STORE_NAME}. No subscription.`}</p>
        <button type="button" className="lic-link" onClick={lic.restoreUnlock} disabled={busy}>Restore Purchases</button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Mac App Store: 7 days free, then one purchase for lifetime use. The trial
// starts by "buying" a free item, so its start lives in the user's Apple ID
// (licensing.rs, mod mac). Built from app_related/apple/free_trial_model.txt;
// the pages are laid out as app_related/apple/paywall_layout.txt says. Fails
// OPEN: until the store confirms it knows the products the app stays usable,
// but never "owned", so the trial bar's Buy button can always be found.
// ---------------------------------------------------------------------------

export const IS_MAC = /Macintosh|Mac OS X/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);
const APPLE_TRIAL_DAYS = 7; // MUST match TRIAL_MS in licensing.rs (mod mac)
// Preview the pages without the store: start | trial | expired | owned,
// optionally ":noprice" (e.g. "trial:noprice"). Read in development only.
const APPLE_DEV_KEY = "sidewire_mac_dev_license";
// The same string is defined in licensing.rs; keep the two identical.
export const APPLE_STORE_UNREACHABLE = "Can't connect to the App Store. Check your internet connection and try again.";
const APPLE_NOT_STORE_BUILD = "Purchases only work in the App Store version of SideWire.";
const APPLE_START_LINE = "Sends notes and files between your own devices over Wi-Fi.";
const APPLE_KEEP_LINE = `Buy ${APP_NAME} to keep ${STOPS}.`;

function appleStoreError(e: unknown) {
  const s = String(e || "");
  if (/only available|only work in|\.app bundle/i.test(s)) return APPLE_NOT_STORE_BUILD;
  return APPLE_STORE_UNREACHABLE;
}

type AppleMsg = { text: string; note: boolean };

export function useAppleLicense() {
  const [storeBuild, setStoreBuild] = useState(false);
  // The store answered about our products: the start page, the countdown and
  // the lock can be trusted.
  const [storeLive, setStoreLive] = useState(false);
  const [owned, setOwned] = useState(true);
  const [trialStartMs, setTrialStartMs] = useState(0);
  const [price, setPrice] = useState("");
  const [offerOpen, setOfferOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<AppleMsg | null>(null);
  // Places with no message line (the trial bar, the footer) answer in an alert.
  const [alertText, setAlertText] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // How far the backend's trial time is ahead of this Mac's clock (a clock set back).
  const clockAhead = useRef(0);
  const devPreview = useRef<string | null>(null);

  const refreshStore = useCallback(async (given?: Status | null) => {
    let status = given;
    if (status === undefined) {
      status = null;
      try { status = await invoke<Status>("iap_status"); } catch {}
    }
    const live = !!(status && status.storeReady);
    setStoreLive(live);
    if (live && status) {
      setOwned(!!status.owned);
      setTrialStartMs(Number(status.trialStartMs) || 0);
      clockAhead.current = Math.max(0, (Number(status.nowMs) || 0) - Date.now());
      setNow(Date.now() + clockAhead.current);
    }
    let p = "";
    try { p = (await invoke<string>("iap_price")) || ""; } catch {}
    if (p) setPrice(p);
  }, []);

  useEffect(() => {
    (async () => {
      // Development only: a release build never reads the preview switch, so it
      // cannot be used to skip the trial.
      let dev: string | null = null;
      if (import.meta.env.DEV) { try { dev = localStorage.getItem(APPLE_DEV_KEY); } catch {} }
      const [devState, devOpt] = String(dev || "").split(":");
      if (["start", "trial", "expired", "owned"].includes(devState)) {
        devPreview.current = devState;
        setStoreBuild(true);
        setStoreLive(true);
        setOwned(devState === "owned");
        setTrialStartMs(devState === "trial" ? Date.now() - 2 * DAY_MS : devState === "expired" ? Date.now() - (APPLE_TRIAL_DAYS + 1) * DAY_MS : 0);
        setPrice(devOpt === "noprice" ? "" : "2,99 €");
        return;
      }
      if (!IS_MAC) return; // Windows, Linux: no App Store purchases
      let status: Status | null = null;
      try { status = await invoke<Status>("iap_status"); } catch {}
      // No store answer: usable, but NOT owned, so the Buy button stays visible.
      setStoreBuild(true);
      setOwned(false);
      await refreshStore(status);
    })();
  }, [refreshStore]);

  // Keep the countdown current and lock the app the moment a trial runs out.
  useEffect(() => {
    if (!storeBuild || owned || trialStartMs <= 0) return;
    const t = window.setInterval(() => setNow(Date.now() + clockAhead.current), 60000);
    return () => window.clearInterval(t);
  }, [storeBuild, owned, trialStartMs]);

  let needsTrialStart = false;
  let trialActive = false;
  let hasAccess = true;
  if (!storeBuild || owned || !storeLive) {
    hasAccess = true; // no store answer fails open: usable, still not owned
  } else if (trialStartMs > 0) {
    trialActive = trialStartMs + APPLE_TRIAL_DAYS * DAY_MS - now > 0;
    hasAccess = trialActive;
  } else {
    needsTrialStart = true;
    hasAccess = false;
  }
  const startUp = needsTrialStart;
  const paywallUp = !needsTrialStart && !hasAccess;
  const offerUp = !owned && !startUp && !paywallUp && offerOpen;
  const pageUp = startUp || paywallUp || offerUp;
  const barShown = storeBuild && !owned && !pageUp;
  const daysLeft = Math.max(1, Math.ceil((trialStartMs + APPLE_TRIAL_DAYS * DAY_MS - now) / DAY_MS));

  const startTrial = useCallback(async () => {
    setMessage(null);
    if (devPreview.current) { setTrialStartMs(Date.now()); setNow(Date.now()); return; }
    setBusy(true);
    try {
      const ms = Number(await invoke<number>("iap_start_trial")) || Date.now();
      setTrialStartMs(ms);
      setNow(Math.max(Date.now() + clockAhead.current, ms));
    } catch (e) {
      setMessage(isUserCancel(e) ? { text: CANCEL_NOTE, note: true } : { text: appleStoreError(e), note: false });
    } finally { setBusy(false); }
  }, []);

  // inline: answer in the page's message line; otherwise in an alert.
  const buy = useCallback(async (inline: boolean) => {
    const say = (text: string, note: boolean) => (inline ? setMessage({ text, note }) : setAlertText(text));
    setMessage(null);
    if (devPreview.current) { setOwned(true); return; }
    setBusy(true);
    try {
      if (await invoke<boolean>("iap_buy")) setOwned(true);
    } catch (e) {
      if (isUserCancel(e)) say(CANCEL_NOTE, true); else say(appleStoreError(e), false);
    } finally { setBusy(false); }
  }, []);

  const restore = useCallback(async (inline: boolean) => {
    const say = (text: string, note: boolean) => (inline ? setMessage({ text, note }) : setAlertText(text));
    setMessage(null);
    if (devPreview.current) { say(owned ? "Purchase restored." : "No purchase found for this Apple ID.", true); return; }
    setBusy(true);
    try {
      await invoke("iap_restore");
      const st = await invoke<Status>("iap_status");
      // No store answer means iap_status returned the editable local cache:
      // never read "owned" from it, and never claim a restore.
      if (!st || !st.storeReady) { say(APPLE_STORE_UNREACHABLE, false); return; }
      setStoreLive(true);
      setOwned(!!st.owned);
      setTrialStartMs(Number(st.trialStartMs) || 0);
      clockAhead.current = Math.max(0, (Number(st.nowMs) || 0) - Date.now());
      setNow(Date.now() + clockAhead.current);
      say(st.owned ? "Purchase restored." : "No purchase found for this Apple ID.", true);
    } catch (e) {
      if (isUserCancel(e)) say(CANCEL_NOTE, true); else say(appleStoreError(e), false);
    } finally { setBusy(false); }
  }, [owned]);

  // The offer: opened from the trial bar when the store has not answered. It
  // asks the store again first. The cross and Esc close it.
  const openOffer = useCallback(async () => {
    setMessage(null);
    setOfferOpen(true);
    if (!devPreview.current) await refreshStore();
  }, [refreshStore]);
  const closeOffer = useCallback(() => { setMessage(null); setOfferOpen(false); }, []);
  const dismissAlert = useCallback(() => setAlertText(null), []);
  // During the trial the bar's button buys; with the store silent it opens the offer.
  const barClick = useCallback(() => {
    if (storeLive && trialActive) buy(false); else openOffer();
  }, [storeLive, trialActive, buy, openOffer]);

  return { storeBuild, storeLive, owned, price, busy, message, alertText, dismissAlert, trialActive, daysLeft, startUp, paywallUp, offerUp, pageUp, barShown, startTrial, buy, restore, closeOffer, barClick };
}

export type AppleLicense = ReturnType<typeof useAppleLicense>;

// The app's mark (the paper plane with its lock) in white, for the 88px
// rounded square at the top of the purchase pages.
export function SideWireMark() {
  return (
    <svg viewBox="0 0 88 88" fill="none" stroke="#fff" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M67 21 19 40l17 7 7 17z" />
      <path d="M67 21 36 47" />
      <rect x="45" y="44" width="16" height="13" rx="2.5" fill="#fff" />
      <path d="M48.5 44v-3.5a4.5 4.5 0 0 1 9 0V44" />
    </svg>
  );
}

// The one place to buy while the app is open and not bought: text on the left,
// the button on the right at its label's width.
export function AppleTrialBar({ lic }: { lic: AppleLicense }) {
  if (!lic.barShown) return null;
  const countdown = lic.storeLive && lic.trialActive;
  const text = countdown
    ? `${lic.daysLeft} ${lic.daysLeft === 1 ? "day" : "days"} left in your free trial`
    : `${APP_NAME} is a one-time purchase`;
  const label = countdown ? (lic.price ? `Buy for ${lic.price}` : "Buy") : `Buy ${APP_NAME}`;
  return (
    <div className="trial-bar">
      <span className="trial-bar-text">{text}</span>
      <button type="button" className="trial-bar-btn" onClick={lic.barClick} disabled={lic.busy}>{label}</button>
    </div>
  );
}

// The start page, the paywall and the offer: one page covering the window, in
// two columns (paywall_layout.txt, section 6). SideWire's window is never
// narrower than 720, so it never needs the one-column page.
export function AppleBuyPage({ lic }: { lic: AppleLicense }) {
  const { offerUp, closeOffer } = lic;
  // Esc closes the offer, never the start page or the paywall.
  useEffect(() => {
    if (!offerUp) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); closeOffer(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [offerUp, closeOffer]);

  if (!lic.pageUp) return null;
  const { startUp, paywallUp, price } = lic;
  const title = startUp ? APP_NAME : paywallUp ? "Your free trial has ended" : `Buy ${APP_NAME}`;
  const line = startUp ? APPLE_START_LINE : APPLE_KEEP_LINE;
  const main = startUp ? "Start Free Trial" : price ? `Buy for ${price}` : `Buy ${APP_NAME}`;

  return (
    <div className="buy-page mac" role="dialog" aria-modal="true">
      {offerUp && <button type="button" className="buy-page-close" onClick={closeOffer} title="Not Now" aria-label="Not Now">✕</button>}
      <div className="buy-mac">
        <div className="buy-mac-left">
          <div className="buy-page-icon"><SideWireMark /></div>
          <h2 className="buy-page-title">{title}</h2>
          <p className="buy-page-line">{price ? line : `${line} You pay once.`}</p>
          <ul className="buy-page-benefits">
            {BENEFITS.map(b => <li key={b}><span className="buy-page-tick">✓</span>{b}</li>)}
          </ul>
        </div>
        <div className="buy-mac-right">
          {price && (
            <div className="buy-page-price">
              <span className="buy-page-plan">Lifetime</span>
              <strong>{price}</strong>
              <span className="buy-page-paid">Paid once. Not a subscription.</span>
            </div>
          )}
          {startUp && (
            <ol className="buy-page-steps">
              <li><strong>Today</strong><span>Messages and files, free for {APPLE_TRIAL_DAYS} days.</span></li>
              <li><strong>Day {APPLE_TRIAL_DAYS}</strong><span>The free trial ends. Nothing is charged.</span></li>
              <li><strong>After that</strong><span>Sending messages and files stops until you buy {APP_NAME}.</span></li>
            </ol>
          )}
          <p className={`buy-page-msg${lic.message?.note ? " note" : ""}`} aria-live="polite">{lic.message?.text || ""}</p>
          <button type="button" className="buy-page-main" onClick={() => (startUp ? lic.startTrial() : lic.buy(true))} disabled={lic.busy}>{main}</button>
          {startUp && <p className="buy-page-small">Nothing is charged automatically.</p>}
          <button type="button" className="buy-page-restore" onClick={() => lic.restore(true)} disabled={lic.busy}>Restore Purchases</button>
        </div>
      </div>
    </div>
  );
}

// The answer to a Buy or Restore pressed where there is no message line: the
// message and an OK button, closed by OK or Esc.
export function AppleLicenseAlert({ lic }: { lic: AppleLicense }) {
  const { alertText, dismissAlert } = lic;
  useEffect(() => {
    if (!alertText) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); dismissAlert(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [alertText, dismissAlert]);
  if (!alertText) return null;
  return (
    <div className="buy-alert-backdrop" onClick={dismissAlert}>
      <div className="buy-alert" role="alertdialog" aria-modal="true" onClick={e => e.stopPropagation()}>
        <p className="buy-alert-text">{alertText}</p>
        <button type="button" className="buy-alert-ok" onClick={dismissAlert} autoFocus>OK</button>
      </div>
    </div>
  );
}
