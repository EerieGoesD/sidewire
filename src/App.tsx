import { Component, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ErrorInfo, ReactNode, MouseEvent } from "react";
import {
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  Clipboard,
  Download,
  FileText,
  History,
  Image as ImageIcon,
  Info,
  Link2,
  Lock,
  LogOut,
  Menu,
  Moon,
  Paperclip,
  Send,
  ShieldCheck,
  Sun,
  Terminal,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import type { PluginListener } from "@tauri-apps/api/core";
import { getVersion, onBackButtonPress } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { writeFile } from "@tauri-apps/plugin-fs";
import { save } from "@tauri-apps/plugin-dialog";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { platform } from "@tauri-apps/plugin-os";
import { getProducts, getProductStatus, purchase, acknowledgePurchase, restorePurchases } from "@choochmeque/tauri-plugin-iap-api";
import { LicenseOverlay, useLicense, useAppleLicense, AppleBuyPage, AppleTrialBar, AppleLicenseAlert, SideWireMark, IS_MAC, IS_HUAWEI, IS_AMAZON, STORE_UNREACHABLE, APPLE_STORE_UNREACHABLE } from "./License";
import type { License, AppleLicense } from "./License";
import "./App.css";

type LinkMessage = {
  id: string;
  sender: string;
  deviceName: string;
  kind: string;
  body: string;
  fileName?: string;
  fileSize?: number;
  fileMime?: string;
  downloadUrl?: string;
  payload?: string; // encrypted relay payload, used to save received files
  createdAt: number;
};

type RoomInfo = { roomCode: string; deviceName: string; devices: string[]; port: number; ip: string; hosting?: boolean; };
type DiscoveredRoom = { roomCode: string; ip: string; port: number };
type SavedConversation = { id: string; label: string; savedAt: number; messages: LinkMessage[] };
type ThemeMode = "dark" | "light";
type RoomMode = "local" | "remote";
// How the active room exchanges data:
//  host   - this app created a local room; others talk to our HTTP server
//  client - this app joined someone else's local room over the LAN
//  relay  - end-to-end encrypted room over the cloud relay
type Transport = "host" | "client" | "relay";

const APP_NAME = "SideWire";

// Open external links through Tauri's opener (plain target="_blank" anchors do
// not open a browser from the webview, especially on Android).
function openExternal(url: string) {
  return (e: MouseEvent) => { e.preventDefault(); openUrl(url).catch(() => {}); };
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|heif|avif|svg)$/i;
function isImageFile(m: { fileMime?: string; fileName?: string }): boolean {
  if (m.fileMime && m.fileMime.startsWith("image/")) return true;
  return !!m.fileName && IMAGE_EXT.test(m.fileName);
}
function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

const MIME_EXT: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif",
  "image/webp": "webp", "image/bmp": "bmp", "image/heic": "heic", "image/heif": "heif",
  "image/svg+xml": "svg", "application/pdf": "pdf", "text/plain": "txt",
};
// Keep the saved file's real extension. Without a dialog filter, Windows uses
// "All Files" and saves with no extension (e.g. "screenshot1" instead of
// "screenshot1.png"). Derive the extension from the name or the mime and pass a
// matching filter so the format is preserved.
function saveTarget(name: string, mime?: string): { defaultPath: string; filters?: { name: string; extensions: string[] }[] } {
  let fileName = name || "file";
  let ext = (fileName.match(/\.([a-zA-Z0-9]+)$/)?.[1] || "").toLowerCase();
  if (!ext && mime && MIME_EXT[mime]) { ext = MIME_EXT[mime]; fileName = `${fileName}.${ext}`; }
  const filters = ext
    ? [{ name: `${ext.toUpperCase()} file`, extensions: [ext] }, { name: "All files", extensions: ["*"] }]
    : undefined;
  return { defaultPath: fileName, filters };
}
const BRAND_PROMPT = "sidewire";
const THEME_STORAGE_KEY = "sidewire-theme";
const ROOM_JOINED_KEY = "sidewire-room-joined";
const DEVICE_NAME_KEY = "sidewire-device-name";
const ROOM_CODE_KEY = "sidewire-room-code";
const ROOM_HOST_KEY = "sidewire-room-host";
const ROOM_TOKEN_KEY = "sidewire-room-token";
const ROOM_MODE_KEY = "sidewire-room-mode";
const RELAY_URL = "wss://sidewire-relay.eeriegoesd.workers.dev"; // relay-worker/ (Cloudflare)
// Hosting a Remote room requires a subscription on the gated stores.
// Android (Play): one subscription product with a monthly AND a yearly base plan.
// Windows (Microsoft Store): two separate add-ons (monthly + yearly).
// macOS (App Store): two auto-renewable subscriptions in one group.
// AppGallery (the Android build with IS_HUAWEI): two auto-renewable subscriptions.
// Linux: Remote stays free.
const REMOTE_PRODUCT_ID = "sidewire_remote_monthly";
// Windows (Microsoft Store): the IAP plugin looks up add-ons by their 12-char
// Store ID (Partner Center), NOT the product id. Android uses REMOTE_PRODUCT_ID
// (one subscription holding both the monthly and yearly base plans).
// Google Play's own page for this subscription (cancel, change plan, payment).
const PLAY_MANAGE_SUB_URL = `https://play.google.com/store/account/subscriptions?sku=${REMOTE_PRODUCT_ID}&package=com.eeriegoesd.sidewire`;
const WIN_MONTHLY_STORE_ID = "9NS8CXVWHH7X";
const WIN_YEARLY_STORE_ID = "9P5JH1TM2CPR";
// macOS (App Store Connect): MUST match the subscription product IDs exactly.
const MAC_MONTHLY_ID = "com.eeriegoesd.sidewire.remote.monthly";
const MAC_YEARLY_ID = "com.eeriegoesd.sidewire.remote.yearly";
// AppGallery Connect: the same two IDs, also in HuaweiIapPlugin.kt and the relay.
const HUAWEI_MONTHLY_ID = "com.eeriegoesd.sidewire.remote.monthly";
const HUAWEI_YEARLY_ID = "com.eeriegoesd.sidewire.remote.yearly";
// The Amazon Appstore build uses the same two IDs and the same calls to Rust.
const OTHER_STORE = IS_HUAWEI || IS_AMAZON;
// Apple's standard licence (Terms of Use), linked on the Mac subscription page.
const APPLE_EULA_URL = "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/";
const PRIVACY_URL = "https://eeriegoesd.com/privacy/sidewire/";
// Shown instantly on the yearly button so the "% off" badge does not pop in after
// the store's live prices load; recomputed from the real prices once they arrive.
const FALLBACK_DISCOUNT_PCT = Math.round((1 - 14.99 / (1.99 * 12)) * 100);
// User-facing file size limits (see the 32 MiB message limit in
// relay-worker/src/index.js and DefaultBodyLimit in src-tauri/src/lib.rs).
const LOCAL_MAX_LABEL = "500 MB";
const REMOTE_MAX_LABEL = "24 MB";
const REMOTE_MAX_BYTES = 24 * 1000 * 1000;

const IS_ANDROID = /Android/i.test(navigator.userAgent);
document.documentElement.classList.toggle("android", IS_ANDROID);

function readTheme(): ThemeMode { return localStorage.getItem(THEME_STORAGE_KEY) === "light" ? "light" : "dark"; }
function readTransport(): Transport {
  const v = localStorage.getItem(ROOM_MODE_KEY);
  if (v === "relay" || v === "remote") return "relay";
  if (v === "client") return "client";
  return "host";
}
function formatBytes(bytes?: number) {
  if (!bytes) return "0 B";
  const u = ["B", "KB", "MB", "GB"]; let v = bytes!, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${u[i]}`;
}
function formatTime(value: number) { return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); }
function genId() { return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }

class ErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean; error: string }> {
  constructor(p: { children: ReactNode }) { super(p); this.state = { hasError: false, error: "" }; }
  static getDerivedStateFromError(_: Error) { return { hasError: true }; }
  componentDidCatch(error: Error, info: ErrorInfo) { this.setState({ error: `${error.message}\n${info.componentStack || ""}` }); }
  render() {
    if (this.state.hasError) return (
      <main className="app-shell"><div style={{ padding: 40, color: "#f0f0f0", textAlign: "center" }}>
        <h2>Something went wrong</h2>
        <pre style={{ color: "#e84a8a", fontSize: 13, marginTop: 16 }}>{this.state.error}</pre>
        <button style={{ marginTop: 20, padding: "10px 20px", cursor: "pointer" }} onClick={() => { this.setState({ hasError: false, error: "" }); window.location.reload(); }}>Reload app</button>
      </div></main>);
    return this.props.children;
  }
}

let notifiedIds = new Set<string>();
async function notifyNewMessage(msg: LinkMessage) {
  if (msg.sender === "system") return;
  if (notifiedIds.has(msg.id)) return;
  notifiedIds.add(msg.id);
  const text = msg.kind === "file" ? `Sent: ${msg.fileName || "file"}` : msg.body;
  let granted = await isPermissionGranted();
  if (!granted) { const p = await requestPermission(); granted = p === "granted"; }
  if (granted) sendNotification({ title: "SideWire", body: text });
}

function App() {
  const [theme, setTheme] = useState<ThemeMode>(readTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    if (IS_ANDROID) invoke("set_window_theme", { theme }).catch(() => {});
  }, [theme]);
  function toggleTheme() { setTheme(c => { const n = c === "dark" ? "light" : "dark"; localStorage.setItem(THEME_STORAGE_KEY, n); return n; }); }
  const lic = useLicense();
  const apple = useAppleLicense();
  return (
    <ErrorBoundary>
      {/* Mac App Store, until bought: the trial bar sits above the app. The two
          wrappers are always there (display: contents off the Mac) so the app
          is never rebuilt when the bar comes or goes. */}
      <div className={`mac-frame${apple.storeBuild ? " on" : ""}${apple.barShown ? " has-bar" : ""}`}>
        <AppleTrialBar lic={apple} />
        <div className="mac-frame-body"><RoomApp theme={theme} onToggleTheme={toggleTheme} lic={lic} apple={apple} /></div>
      </div>
      <LicenseOverlay lic={lic} />
      <AppleBuyPage lic={apple} />
      <AppleLicenseAlert lic={apple} />
    </ErrorBoundary>
  );
}

function ThemeToggle({ theme, onToggleTheme }: { theme: ThemeMode; onToggleTheme: () => void }) {
  const Icon = theme === "dark" ? Sun : Moon;
  return <button type="button" className="theme-toggle" onClick={onToggleTheme} title="Switch theme"><Icon size={17} /><span>{theme === "dark" ? "Light" : "Dark"}</span></button>;
}

const URL_RE = /(https?:\/\/[^\s]+)/i;

function ImageThumb({ m, load, onClick }: { m: LinkMessage; load: (m: LinkMessage) => Promise<string>; onClick: () => void }) {
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    load(m).then(u => { if (alive) setUrl(u); }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [m.id]);
  if (failed) return null;
  if (!url) return <div className="msg-image msg-image-loading">Loading...</div>;
  return <img className="msg-image" src={url} alt={m.fileName || "image"} onClick={onClick} />;
}

function MessageTranscript({ messages, onSaveFile, onPreview, getImageUrl, selfName }: { messages: LinkMessage[]; onSaveFile?: (m: LinkMessage) => void; onPreview?: (m: LinkMessage) => void; getImageUrl?: (m: LinkMessage) => Promise<string>; selfName?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollTo({ top: ref.current.scrollHeight, behavior: "smooth" }); }, [messages.length]);
  return <div className="transcript" ref={ref}>
    {messages.map(m => {
      const cls = m.sender === "system" ? "system" : (m.deviceName && selfName && m.deviceName === selfName) ? "mine" : "other";
      const hasData = !!(m.payload || m.downloadUrl);
      const isImg = m.kind === "file" && isImageFile(m);
      const showThumb = isImg && !!getImageUrl && hasData;
      const canPreview = isImg && !!onPreview && hasData;
      const linkUrl = m.kind !== "file" ? (m.body.match(URL_RE)?.[0] || "") : "";
      return (
      <article className={`message ${cls}`} key={m.id}>
        <div className="message-meta"><span>{m.deviceName || m.sender}</span><time>{formatTime(m.createdAt)}</time></div>
        <p>{m.body}</p>
        {linkUrl && <button type="button" className="file-save-btn" title="Open link" onClick={() => openUrl(linkUrl).catch(() => {})}><Link2 size={16} /><span>Open Link</span></button>}
        {m.kind === "file" && (showThumb
          ? <div className="image-message">
              <ImageThumb m={m} load={getImageUrl!} onClick={() => onPreview?.(m)} />
              {onSaveFile && <button type="button" className="file-save-btn" title="Save file" onClick={e => { e.stopPropagation(); onSaveFile(m); }}><Download size={16} /><span>Save</span></button>}
            </div>
          : <div className={`file-card${canPreview ? " file-card-clickable" : ""}`} onClick={canPreview ? () => onPreview!(m) : undefined}>
              {isImg ? <ImageIcon size={20} /> : <FileText size={20} />}
              <div><strong>{m.fileName}</strong><span>{formatBytes(m.fileSize)}{canPreview ? " - tap to view" : ""}</span></div>
              {onSaveFile && hasData && <button type="button" className="file-save-btn" title="Save file" onClick={e => { e.stopPropagation(); onSaveFile(m); }}><Download size={16} /><span>Save</span></button>}
            </div>)}
      </article>
      );
    })}
  </div>;
}

function RoomApp({ theme, onToggleTheme, lic, apple }: { theme: ThemeMode; onToggleTheme: () => void; lic: License; apple: AppleLicense }) {
  const [roomInfo, setRoomInfo] = useState<RoomInfo | null>(null);
  const [messages, setMessages] = useState<LinkMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  // Quitting the app means leaving the room: always start at the lobby, never
  // auto-restore a prior session. (The clear-on-launch effect below wipes the
  // stale room state.)
  const [view, setView] = useState<"lobby" | "create" | "join" | "chat">("lobby");
  const [myDeviceName, setMyDeviceName] = useState(() => localStorage.getItem(DEVICE_NAME_KEY) || "");
  const [roomMode, setRoomMode] = useState<RoomMode>("local"); // create-view selection only
  const [transport, setTransport] = useState<Transport>(readTransport);
  const [roomPassword, setRoomPassword] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [joinPassword, setJoinPassword] = useState("");
  const [joinDeviceName, setJoinDeviceName] = useState(() => localStorage.getItem(DEVICE_NAME_KEY) || "");
  const [scanning, setScanning] = useState(false);
  const [notice, setNotice] = useState(""); // yellow status text (scanning, looking) - not an error
  const [busy, setBusy] = useState<"" | "creating" | "opening" | "joining">("");
  const [foundRooms, setFoundRooms] = useState<DiscoveredRoom[]>([]);
  const messagesRef = useRef<LinkMessage[]>([]);
  const [savedConversations, setSavedConversations] = useState<SavedConversation[]>([]);
  const [viewingSaved, setViewingSaved] = useState<SavedConversation | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const relayQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [isHost, setIsHost] = useState(true);

  const transportRef = useRef<Transport>(transport);
  useEffect(() => { transportRef.current = transport; }, [transport]);
  const hostRef = useRef<string>(localStorage.getItem(ROOM_HOST_KEY) || "");
  const tokenRef = useRef<string>(localStorage.getItem(ROOM_TOKEN_KEY) || "");

  // Leaving on exit: clear any persisted room session on launch so a restart
  // never drops the user back into a room they have effectively already left.
  useEffect(() => {
    localStorage.removeItem(ROOM_JOINED_KEY);
    localStorage.removeItem(ROOM_CODE_KEY);
    localStorage.removeItem(ROOM_HOST_KEY);
    localStorage.removeItem(ROOM_TOKEN_KEY);
    hostRef.current = "";
    tokenRef.current = "";
  }, []);

  // App version (from tauri.conf.json) for the info popup and the footer.
  const [appVersion, setAppVersion] = useState("");
  const [showInfo, setShowInfo] = useState(false);
  const [preview, setPreview] = useState<{ url: string; name: string; mime: string; b64: string } | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [toast, setToast] = useState("");
  const toastTimer = useRef<number | null>(null);
  function showToast(msg: string) {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 2600);
  }
  useEffect(() => { getVersion().then(setAppVersion).catch(() => {}); }, []);
  const remoteRoomReadyRef = useRef(false);
  const relayCodeRef = useRef<string>(""); // remembers the relay room code across mode toggles

  // Remote subscription gate. Gated stores: Android (Play, relay-verified),
  // Windows (Microsoft Store, client-side) and macOS (App Store, client-side).
  // Linux: free.
  const platformRef = useRef<string>("");
  const isAndroidRef = useRef(false);
  const isMacRef = useRef(false);
  const gatedPlatformRef = useRef(false); // android, windows or macos -> Remote needs a sub
  const purchaseTokenRef = useRef<string>("");
  // AppGallery: Huawei's signed record of the subscription. Amazon: the receipt
  // the relay asks Amazon about. The relay checks either.
  const storeProofRef = useRef<{ store: "huawei"; data: string; signature: string; algorithm: string } | { store: "amazon"; receiptId: string; userId: string } | null>(null);
  // AppGallery sells the Remote plans only once Huawei has approved them. Until
  // it answers with a plan (or one is owned), Remote hosting is not shown;
  // joining a Remote room works all the same.
  const [remoteOffered, setRemoteOffered] = useState(!OTHER_STORE);
  const [remoteEntitled, setRemoteEntitled] = useState(false);
  const [showPaywall, setShowPaywall] = useState(false);
  const [paywallPrice, setPaywallPrice] = useState("");
  const [paywallYearlyPrice, setPaywallYearlyPrice] = useState("");
  const [yearlyDiscountPct, setYearlyDiscountPct] = useState(0);
  const [paywallBusy, setPaywallBusy] = useState(false);
  // Mac subscription page: the plan picked and its message line.
  const [remotePlan, setRemotePlan] = useState<"monthly" | "yearly">("monthly");
  const [remoteMsg, setRemoteMsg] = useState<{ text: string; note: boolean } | null>(null);

  const refreshEntitlement = useCallback(async () => {
    try {
      if (OTHER_STORE) {
        const r = await invoke<{ owned: boolean; data?: string; signature?: string; algorithm?: string; receiptId?: string; userId?: string }>("store_remote", { what: "remoteOwned" });
        if (IS_AMAZON) storeProofRef.current = r.owned && r.receiptId && r.userId ? { store: "amazon", receiptId: r.receiptId, userId: r.userId } : null;
        else storeProofRef.current = r.owned && r.data && r.signature ? { store: "huawei", data: r.data, signature: r.signature, algorithm: r.algorithm || "" } : null;
        setRemoteEntitled(!!storeProofRef.current);
        if (storeProofRef.current) setRemoteOffered(true);
        return !!storeProofRef.current;
      }
      // Android: one subscription covers both plans (by product id).
      // Windows: check both add-ons by their Store ID. macOS: both subscriptions.
      const ids = isAndroidRef.current ? [REMOTE_PRODUCT_ID] : isMacRef.current ? [MAC_MONTHLY_ID, MAC_YEARLY_ID] : [WIN_MONTHLY_STORE_ID, WIN_YEARLY_STORE_ID];
      for (const id of ids) {
        const status: any = await getProductStatus(id, "subs");
        if (status?.isOwned) {
          if (status?.purchaseToken) purchaseTokenRef.current = status.purchaseToken;
          setRemoteEntitled(true);
          return true;
        }
      }
      setRemoteEntitled(false);
      return false;
    } catch { return false; }
  }, []);

  useEffect(() => {
    (async () => {
      let p = ""; try { p = await platform(); } catch {}
      platformRef.current = p;
      isAndroidRef.current = p === "android";
      isMacRef.current = p === "macos";
      gatedPlatformRef.current = p === "android" || p === "windows" || p === "macos";
      if (OTHER_STORE) loadRemoteOffers().then(o => { if (o.monthly || o.yearly) setRemoteOffered(true); }).catch(() => {});
      if (gatedPlatformRef.current) await refreshEntitlement();
      else setRemoteEntitled(true); // Linux: Remote is free
    })();
  }, [refreshEntitlement]);

  // Resolve the monthly and yearly purchase options for the current store.
  // Android: both plans are base-plan offers under the one subscription product.
  // Windows: two separate add-on products.
  async function loadRemoteOffers(): Promise<{
    monthly: { productId: string; offerToken?: string; price: string; micros: number } | null;
    yearly: { productId: string; offerToken?: string; price: string; micros: number } | null;
  }> {
    // AppGallery: a plan it does not sell (yet) is left out.
    if (OTHER_STORE) {
      const r = await invoke<Record<"monthly" | "yearly", { price: string; micros: number } | undefined>>("store_remote", { what: "remoteProducts" });
      const plan = (p: { price: string; micros: number } | undefined, productId: string) => p ? { productId, price: p.price || "", micros: Number(p.micros || 0) } : null;
      return { monthly: plan(r.monthly, HUAWEI_MONTHLY_ID), yearly: plan(r.yearly, HUAWEI_YEARLY_ID) };
    }
    if (isAndroidRef.current) {
      const r: any = await getProducts([REMOTE_PRODUCT_ID], "subs");
      const products: any[] = Array.isArray(r) ? r : (r?.products ?? []);
      const offers: any[] = products?.[0]?.subscriptionOfferDetails ?? [];
      const lastPhase = (o: any) => { const ph = o?.pricingPhases?.pricingPhaseList ?? o?.pricingPhases ?? []; return ph[ph.length - 1] ?? ph[0]; };
      const period = (o: any) => String(lastPhase(o)?.billingPeriod ?? "");
      const price = (o: any) => lastPhase(o)?.formattedPrice ?? "";
      const micros = (o: any) => Number(lastPhase(o)?.priceAmountMicros ?? 0);
      const yearly = offers.find(o => period(o).includes("Y")) ?? null;
      const monthly = offers.find(o => o !== yearly && period(o).includes("M")) ?? offers.find(o => o !== yearly) ?? null;
      return {
        monthly: monthly ? { productId: REMOTE_PRODUCT_ID, offerToken: monthly.offerToken, price: price(monthly), micros: micros(monthly) } : null,
        yearly: yearly ? { productId: REMOTE_PRODUCT_ID, offerToken: yearly.offerToken, price: price(yearly), micros: micros(yearly) } : null,
      };
    }
    // macOS (App Store): two subscriptions. A plan the store did not return is
    // left out (null); its price is never made up.
    if (isMacRef.current) {
      const r: any = await getProducts([MAC_MONTHLY_ID, MAC_YEARLY_ID], "subs");
      const products: any[] = Array.isArray(r) ? r : (r?.products ?? []);
      const pick = (id: string) => {
        const p = products.find(x => x?.productId === id);
        return p ? { productId: id, price: String(p.formattedPrice ?? ""), micros: 0 } : null;
      };
      return { monthly: pick(MAC_MONTHLY_ID), yearly: pick(MAC_YEARLY_ID) };
    }
    // Windows (Microsoft Store): two add-ons, queried by Store ID.
    const r: any = await getProducts([WIN_MONTHLY_STORE_ID, WIN_YEARLY_STORE_ID], "subs");
    const products: any[] = Array.isArray(r) ? r : (r?.products ?? []);
    const byId = (id: string) => products.find(p => (p?.productId ?? p?.id) === id);
    const price = (p: any) => p?.formattedPrice ?? p?.price ?? p?.priceString ?? "";
    const micros = (p: any) => Number(p?.priceAmountMicros ?? 0);
    const m = byId(WIN_MONTHLY_STORE_ID), y = byId(WIN_YEARLY_STORE_ID);
    return {
      monthly: { productId: WIN_MONTHLY_STORE_ID, price: m ? price(m) : "", micros: m ? micros(m) : 0 },
      yearly: { productId: WIN_YEARLY_STORE_ID, price: y ? price(y) : "", micros: y ? micros(y) : 0 },
    };
  }

  async function openPaywall() {
    setRemoteMsg(null);
    setShowPaywall(true); setError(""); setPaywallPrice(""); setPaywallYearlyPrice(""); setYearlyDiscountPct(FALLBACK_DISCOUNT_PCT);
    try {
      const offers = await loadRemoteOffers();
      setPaywallPrice(offers.monthly?.price || "");
      setPaywallYearlyPrice(offers.yearly?.price || "");
      const m = offers.monthly?.micros ?? 0, y = offers.yearly?.micros ?? 0;
      if (m > 0 && y > 0) {
        const pct = Math.round((1 - y / (m * 12)) * 100);
        setYearlyDiscountPct(pct > 0 ? pct : 0);
      }
    } catch {}
  }

  // macOS: answers in the subscription page's own message line, in Apple's words.
  async function subscribeRemoteMac(plan: "monthly" | "yearly") {
    if (paywallBusy) return;
    setPaywallBusy(true); setRemoteMsg(null);
    try {
      const offers = await loadRemoteOffers();
      const sel = plan === "yearly" ? offers.yearly : offers.monthly;
      if (!sel) { setRemoteMsg({ text: APPLE_STORE_UNREACHABLE, note: false }); return; }
      const result: any = await purchase(sel.productId, "subs");
      if ((await refreshEntitlement()) || result?.purchaseToken) { setRemoteEntitled(true); setShowPaywall(false); }
      else setRemoteMsg({ text: APPLE_STORE_UNREACHABLE, note: false });
    } catch (err) {
      setRemoteMsg(/cancel/i.test(String(err)) ? { text: "Purchase canceled.", note: true } : { text: APPLE_STORE_UNREACHABLE, note: false });
    } finally { setPaywallBusy(false); }
  }

  async function restoreRemoteMac() {
    if (paywallBusy) return;
    setPaywallBusy(true); setRemoteMsg(null);
    try {
      await restorePurchases("subs");
      if (await refreshEntitlement()) setShowPaywall(false);
      else setRemoteMsg({ text: "No subscription found for this Apple ID.", note: true });
    } catch { setRemoteMsg({ text: APPLE_STORE_UNREACHABLE, note: false }); }
    finally { setPaywallBusy(false); }
  }

  // The Mac subscription page is an offer: the cross and Esc close it.
  function closeRemoteMac() { if (!paywallBusy) { setShowPaywall(false); setRemoteMsg(null); } }
  const closeRemoteMacRef = useRef(closeRemoteMac);
  closeRemoteMacRef.current = closeRemoteMac;
  useEffect(() => {
    if (!showPaywall || !IS_MAC) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); closeRemoteMacRef.current(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showPaywall]);

  async function subscribeRemote(plan: "monthly" | "yearly") {
    if (paywallBusy) return;
    setPaywallBusy(true); setError("");
    try {
      const offers = await loadRemoteOffers();
      const sel = plan === "yearly" ? offers.yearly : offers.monthly;
      if (!sel) { setError("That plan is not available right now."); setPaywallBusy(false); return; }
      if (OTHER_STORE) {
        // The plugin answers only once Huawei's signed record is there.
        await invoke("store_remote", { what: "buyRemote", productId: sel.productId });
        if (await refreshEntitlement()) setShowPaywall(false);
        else setError("Purchase was not completed.");
        setPaywallBusy(false);
        return;
      }
      const result: any = await purchase(sel.productId, "subs", sel.offerToken ? { offerToken: sel.offerToken } : undefined);
      const token = result?.purchaseToken;
      if (token) { purchaseTokenRef.current = token; try { await acknowledgePurchase(token); } catch {} }
      const active = await refreshEntitlement();
      if (active || token) { setRemoteEntitled(true); setShowPaywall(false); }
      else setError("Purchase was not completed.");
    } catch (err) {
      const s = String(err);
      setError(/cancel/i.test(s) ? "Purchase canceled." : OTHER_STORE ? STORE_UNREACHABLE : s);
    }
    setPaywallBusy(false);
  }

  // Huawei's own page for this app's subscriptions (cancel, change plan).
  function manageRemote() {
    if (OTHER_STORE) invoke("store_remote", { what: "manageRemote" }).catch(() => showToast(`Can't open ${IS_AMAZON ? "Amazon" : "AppGallery"}'s subscriptions`));
    else openUrl(PLAY_MANAGE_SUB_URL).catch(() => {});
  }

  async function restorePurchase() {
    setPaywallBusy(true); setError("");
    const active = await refreshEntitlement();
    if (active) { setShowPaywall(false); } else setError(`No active subscription found for this ${IS_HUAWEI ? "HUAWEI ID" : IS_AMAZON ? "Amazon account" : IS_ANDROID ? "Google account" : "Microsoft account"}.`);
    setPaywallBusy(false);
  }

  // Mobile slide-in drawers (swipe right = links, swipe left = room info)
  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  function onChatTouchStart(e: React.TouchEvent) { const t = e.touches[0]; touchStart.current = { x: t.clientX, y: t.clientY }; }
  function onChatTouchEnd(e: React.TouchEvent) {
    const s = touchStart.current; touchStart.current = null; if (!s) return;
    const t = e.changedTouches[0]; const dx = t.clientX - s.x; const dy = t.clientY - s.y;
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.4) return; // ignore taps / vertical scrolls
    if (dx > 0) { if (rightOpen) setRightOpen(false); else setLeftOpen(true); }
    else { if (leftOpen) setLeftOpen(false); else setRightOpen(true); }
  }
  function closeDrawers() { setLeftOpen(false); setRightOpen(false); }

  // Android Back closes what is open, topmost first. The listener is only
  // registered while something is open, so Back with nothing open leaves the app.
  // The trial's start screen and paywall have no way out, so Back leaves the app there.
  const licBlocking = lic.card === "start" || lic.card === "paywall";
  const backOpen = !licBlocking && (lic.card === "offer" || showPaywall || !!preview || showInfo || leftOpen || rightOpen || !!viewingSaved || view === "join" || view === "create");
  const closeTopmostRef = useRef<() => void>(() => {});
  closeTopmostRef.current = () => {
    if (lic.card === "offer") lic.closeOffer();
    else if (showPaywall) { if (!paywallBusy) { setShowPaywall(false); setError(""); } }
    else if (preview) setPreview(null);
    else if (showInfo) setShowInfo(false);
    else if (leftOpen || rightOpen) closeDrawers();
    else if (viewingSaved) handleBackToLive();
    else if (view === "join") { setNotice(""); setError(""); setView("lobby"); }
    else if (view === "create") { if (busy !== "opening") cancelCreate(); }
  };
  useEffect(() => {
    if (!IS_ANDROID || !backOpen) return;
    let listener: PluginListener | null = null;
    let alive = true;
    onBackButtonPress(() => closeTopmostRef.current())
      .then(l => { if (alive) listener = l; else l.unregister().catch(() => {}); })
      .catch(() => {});
    return () => { alive = false; listener?.unregister().catch(() => {}); };
  }, [backOpen]);

  function setTransportPersist(t: Transport) { transportRef.current = t; setTransport(t); localStorage.setItem(ROOM_MODE_KEY, t); }
  function systemMsg(body: string) { return { sender: "system", deviceName: "system", kind: "text", body, createdAt: Date.now() }; }
  function addLocalMessage(m: Partial<LinkMessage> & { body: string }) {
    const entry: LinkMessage = {
      id: genId(), sender: m.sender === "system" ? "system" : "user", deviceName: m.deviceName || "unknown",
      kind: m.kind || "text", body: m.body, fileName: m.fileName, fileSize: m.fileSize, fileMime: m.fileMime,
      payload: m.payload, downloadUrl: m.downloadUrl, createdAt: m.createdAt || Date.now(),
    };
    setMessages(prev => { const next = [...prev, entry]; messagesRef.current = next; return next; });
    if (entry.sender !== "system" && document.visibilityState === "hidden") notifyNewMessage(entry);
  }

  const refreshRoomInfo = useCallback(async () => { try { setRoomInfo(await invoke<RoomInfo>("get_room_info")); } catch {} }, []);
  const refreshMessages = useCallback(async () => {
    try {
      let next: LinkMessage[];
      if (transportRef.current === "client") {
        const host = hostRef.current, token = tokenRef.current;
        if (!host || !token) return;
        const r = await fetch(`http://${host}/api/messages?token=${encodeURIComponent(token)}`, { cache: "no-store" });
        if (!r.ok) return;
        next = await r.json();
      } else if (transportRef.current === "host") {
        next = await invoke<LinkMessage[]>("list_messages");
      } else { return; } // relay is push-based
      if (next.length > messagesRef.current.length && document.visibilityState === "hidden") { for (let i = messagesRef.current.length; i < next.length; i++) notifyNewMessage(next[i]); }
      messagesRef.current = next; setMessages(next); setError("");
    } catch {}
  }, []);
  const refreshSavedConversations = useCallback(async () => { try { setSavedConversations(await invoke<SavedConversation[]>("list_saved_conversations")); } catch {} }, []);

  useEffect(() => {
    if (view !== "chat") return;
    refreshSavedConversations();
    if (transport === "relay") return; // relay pushes over the websocket
    if (transport === "host") refreshRoomInfo();
    refreshMessages();
    const id = window.setInterval(() => { if (transportRef.current === "host") refreshRoomInfo(); refreshMessages(); }, 1500);
    return () => window.clearInterval(id);
  }, [view, transport, refreshRoomInfo, refreshMessages, refreshSavedConversations]);

  // ── Relay (remote, end-to-end encrypted) ──

  async function mapRelayHistory(items: any[]): Promise<LinkMessage[]> {
    const out: LinkMessage[] = [];
    for (const m of items) {
      if (m.kind === "file") {
        let meta = { fileName: "file", fileMime: "", fileSize: m.fileSize || 0 };
        try { meta = await invoke("remote_file_meta", { payload: m.payload }); } catch {}
        out.push({ id: genId(), sender: "user", deviceName: m.deviceName, kind: "file", body: `sent ${meta.fileName}`, fileName: meta.fileName, fileSize: meta.fileSize, fileMime: meta.fileMime, payload: m.payload, createdAt: m.createdAt });
      } else {
        let body = "[unable to decrypt]";
        try { body = await invoke<string>("remote_decrypt_text", { payload: m.payload }); } catch {}
        out.push({ id: genId(), sender: m.sender === "system" ? "system" : "user", deviceName: m.deviceName, kind: "text", body, createdAt: m.createdAt });
      }
    }
    return out;
  }

  async function handleRelayEvent(msg: any) {
    switch (msg.type) {
      case "room_created":
        relayCodeRef.current = msg.roomCode;
        localStorage.setItem(ROOM_CODE_KEY, msg.roomCode);
        setRoomInfo({ roomCode: msg.roomCode, deviceName: myDeviceName, devices: [], port: 0, ip: "" });
        setError("");
        break;
      case "room_joined": {
        localStorage.setItem(ROOM_CODE_KEY, msg.roomCode);
        setRoomInfo({ roomCode: msg.roomCode, deviceName: myDeviceName, devices: [], port: 0, ip: "" });
        const mapped = msg.messages ? await mapRelayHistory(msg.messages) : [];
        messagesRef.current = mapped; setMessages(mapped);
        setTransportPersist("relay"); setIsHost(false);
        localStorage.setItem(ROOM_JOINED_KEY, "true");
        setBusy(""); setError(""); setNotice(""); setView("chat");
        break;
      }
      case "message": {
        let body = "[unable to decrypt]";
        try { body = await invoke<string>("remote_decrypt_text", { payload: msg.payload }); } catch {}
        addLocalMessage({ sender: msg.sender, deviceName: msg.deviceName, kind: "text", body, createdAt: msg.createdAt });
        break;
      }
      case "file": {
        let meta = { fileName: "file", fileMime: "", fileSize: msg.fileSize || 0 };
        try { meta = await invoke("remote_file_meta", { payload: msg.payload }); } catch {}
        addLocalMessage({ sender: "user", deviceName: msg.deviceName, kind: "file", body: `sent ${meta.fileName}`, fileName: meta.fileName, fileSize: meta.fileSize, fileMime: meta.fileMime, payload: msg.payload, createdAt: msg.createdAt });
        break;
      }
      case "user_joined": addLocalMessage(systemMsg(`${msg.deviceName} joined`)); break;
      case "user_left": addLocalMessage(systemMsg(`${msg.deviceName} left`)); break;
      case "room_closed": addLocalMessage(systemMsg("Room closed by host")); break;
      case "error":
        setBusy(""); setNotice("");
        // Relay rejected an unsubscribed Android host: show the paywall.
        if (msg.message === "subscription_required") {
          remoteRoomReadyRef.current = false; relayCodeRef.current = "";
          if (wsRef.current) { wsRef.current.close(); wsRef.current = null; }
          setRemoteEntitled(false); setView("create"); openPaywall();
          break;
        }
        setError(msg.message || "Relay error");
        // Join failures: bounce back to the join screen.
        if (/password|not found|not ready|full/i.test(msg.message || "") && !isHost) {
          if (wsRef.current) { wsRef.current.close(); wsRef.current = null; }
          localStorage.removeItem(ROOM_JOINED_KEY); setView("join");
        }
        break;
    }
  }

  function connectRelay(url: string, onReady?: () => void) {
    if (wsRef.current) wsRef.current.close();
    const ws = new WebSocket(url);
    wsRef.current = ws;
    // Send the create/join only once the socket is actually open. The relay
    // machine can cold-start (Fly.io), so a fixed timer would race and hang.
    ws.onopen = () => { onReady?.(); };
    // Handled one at a time, in arrival order: a joiner's history arrives as a run of events.
    ws.onmessage = (event) => {
      let msg: any; try { msg = JSON.parse(event.data); } catch { return; }
      relayQueueRef.current = relayQueueRef.current.then(() => handleRelayEvent(msg)).catch(() => {});
    };
    ws.onerror = () => { setError("Could not connect to relay server."); remoteRoomReadyRef.current = false; setBusy(""); };
    ws.onclose = () => {};
  }

  function sendRelay(type: string, data: any = {}) { if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify({ type, deviceName: myDeviceName || "Me", ...data })); }

  // ── Create flow ──

  async function createRoom() {
    if (busy) return;
    setBusy("creating");
    const name = myDeviceName.trim() || "My Device";
    localStorage.setItem(DEVICE_NAME_KEY, name);
    remoteRoomReadyRef.current = false;
    relayCodeRef.current = "";
    if (wsRef.current) { wsRef.current.close(); wsRef.current = null; }
    setRoomMode("local");
    try { setRoomInfo(await invoke<RoomInfo>("get_room_info")); setView("create"); } catch (err) { setError(String(err)); }
    finally { setBusy(""); }
  }

  // What the relay checks before it opens a room: Google's purchase token,
  // Huawei's signed record, or the Microsoft Store's key for this person.
  async function hostProof(): Promise<{ purchaseToken?: string; proof?: unknown }> {
    if (OTHER_STORE) return { proof: storeProofRef.current };
    if (isAndroidRef.current) return { purchaseToken: purchaseTokenRef.current };
    if (platformRef.current !== "windows") return {};
    try {
      const r = await fetch(`${RELAY_URL.replace(/^wss/, "https")}/microsoft-ticket`, { cache: "no-store", signal: AbortSignal.timeout(6000) });
      const { ticket } = await r.json();
      if (!ticket) return {}; // the relay does not check Microsoft yet
      return { proof: { store: "microsoft", key: await invoke<string>("microsoft_store_key", { ticket }) } };
    } catch { return {}; }
  }

  function chooseCreateMode(mode: RoomMode) {
    setError("");
    if (mode === "remote") {
      // Android, Windows and Mac: hosting Remote requires an active subscription.
      if (gatedPlatformRef.current && !remoteEntitled) { setRoomMode("remote"); openPaywall(); return; }
      setRoomMode("remote");
      if (relayCodeRef.current) {
        setRoomInfo({ roomCode: relayCodeRef.current, deviceName: myDeviceName, devices: [], port: 0, ip: "" });
      } else {
        setRoomInfo({ roomCode: "Connecting...", deviceName: myDeviceName, devices: [], port: 0, ip: "" });
        if (!remoteRoomReadyRef.current) {
          remoteRoomReadyRef.current = true;
          connectRelay(`${RELAY_URL}/?create=1`, async () => {
            const ws = wsRef.current;
            const proof = await hostProof();
            // Cancelled, or another room started, while the store answered.
            if (wsRef.current === ws) sendRelay("create_room", { client: platformRef.current || "desktop", ...proof });
          });
        }
      }
    } else {
      setRoomMode("local");
      refreshRoomInfo();
    }
  }

  async function openRoom() {
    if (busy) return;
    setBusy("opening");
    try {
      localStorage.setItem(DEVICE_NAME_KEY, myDeviceName.trim() || "My Device");
      if (roomMode === "remote") {
        const code = roomInfo?.roomCode;
        if (!code || code === "Connecting...") { setError("Still connecting to the relay, try again in a moment."); return; }
        if (!roomPassword.trim()) { setError("Set a room password - it is required for remote rooms."); return; }
        const res = await invoke<{ authHash: string }>("remote_set_key", { password: roomPassword.trim(), roomCode: code });
        sendRelay("set_auth", { authHash: res.authHash });
        setTransportPersist("relay"); setIsHost(true);
        localStorage.setItem(ROOM_JOINED_KEY, "true");
        setView("chat");
        addLocalMessage(systemMsg(`Room opened. Share code: ${code}`));
      } else {
        if (wsRef.current) { wsRef.current.close(); wsRef.current = null; }
        setTransportPersist("host"); setIsHost(true);
        invoke("start_local_hosting").catch(() => {}); // begin broadcasting now, not at launch
        localStorage.setItem(ROOM_JOINED_KEY, "true");
        setView("chat"); refreshRoomInfo(); refreshMessages();
      }
    } catch (err) { setError(String(err)); }
    finally { setBusy(""); }
  }

  function cancelCreate() {
    if (wsRef.current) { wsRef.current.close(); wsRef.current = null; }
    remoteRoomReadyRef.current = false; relayCodeRef.current = "";
    setView("lobby"); setError("");
  }

  async function copyRoomCode() { if (!roomInfo) return; try { await navigator.clipboard.writeText(roomInfo.roomCode); setCopied(true); window.setTimeout(() => setCopied(false), 1400); } catch {} }

  // Actively probe the local /24 subnet over HTTP. This works even when Android
  // Wi-Fi drops incoming UDP broadcasts, so the user never has to type an IP.
  async function sweepLan(): Promise<DiscoveredRoom[]> {
    let me: RoomInfo;
    try { me = await invoke<RoomInfo>("get_room_info"); } catch { return []; }
    const ip = me.ip || "";
    if (!ip || ip.startsWith("127.")) return [];
    const base = ip.replace(/\.\d+$/, ".");
    const ownCode = me.roomCode;
    const found: DiscoveredRoom[] = [];
    const port = 8765; // primary LAN port the host binds (see LAN_PORT_START in Rust)
    const probe = async (host: string) => {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 800);
        const r = await fetch(`http://${host}:${port}/api/room`, { cache: "no-store", signal: ctrl.signal });
        clearTimeout(timer);
        if (r.ok) { const info: RoomInfo = await r.json(); if (info.roomCode && info.roomCode !== ownCode && info.hosting) found.push({ roomCode: info.roomCode, ip: host, port }); }
      } catch {}
    };
    const hosts: string[] = [];
    for (let i = 1; i <= 254; i++) hosts.push(base + i);
    const BATCH = 51;
    for (let i = 0; i < hosts.length; i += BATCH) await Promise.all(hosts.slice(i, i + BATCH).map(probe));
    return found;
  }

  // Combine the HTTP subnet sweep with UDP discovery (bonus when broadcast works).
  async function discoverLan(): Promise<DiscoveredRoom[]> {
    const [sweep, udp] = await Promise.all([
      sweepLan(),
      invoke<DiscoveredRoom[]>("discover_rooms", { timeoutSecs: 2 }).catch(() => [] as DiscoveredRoom[]),
    ]);
    const byCode = new Map<string, DiscoveredRoom>();
    for (const r of [...sweep, ...udp]) if (r.roomCode && !byCode.has(r.roomCode)) byCode.set(r.roomCode, r);
    return [...byCode.values()];
  }

  async function scanNetwork() {
    setScanning(true); setFoundRooms([]); setError(""); setNotice("Scanning your Wi-Fi network...");
    try {
      // A room created moments ago may not answer the first sweep yet, so try
      // again after a short wait before giving up.
      let rooms = await discoverLan();
      if (rooms.length === 0) {
        setNotice("Still scanning... give the other device a moment.");
        await new Promise(r => setTimeout(r, 1500));
        rooms = await discoverLan();
      }
      setFoundRooms(rooms);
      setNotice(rooms.length === 0
        ? "No rooms found yet. Make sure the other device opened a Local room on the same Wi-Fi, then tap scan again."
        : "");
    } catch (err) { setError(String(err)); setNotice(""); }
    setScanning(false);
  }

  // ── Join flow ──

  async function resolvePort(ip: string, code: string, known: number): Promise<number> {
    if (known > 0) return known;
    // Scan the known LAN port range the host binds to (see LAN_PORT_START in Rust).
    for (let p = 8765; p <= 8784; p++) {
      try { const r = await fetch(`http://${ip}:${p}/api/room`, { cache: "no-store" }); if (r.ok) { const i: RoomInfo = await r.json(); if (i.roomCode === code) return p; } } catch {}
    }
    return 0;
  }

  async function joinLocalHost(ip: string, port: number, code: string, name: string): Promise<boolean> {
    try {
      const r = await fetch(`http://${ip}:${port}/api/join?device=${encodeURIComponent(name)}`, { cache: "no-store" });
      if (!r.ok) return false;
      const d = await r.json();
      hostRef.current = `${ip}:${port}`; tokenRef.current = d.token;
      localStorage.setItem(ROOM_HOST_KEY, hostRef.current); localStorage.setItem(ROOM_TOKEN_KEY, d.token);
      localStorage.setItem(ROOM_CODE_KEY, code); localStorage.setItem(ROOM_JOINED_KEY, "true");
      setTransportPersist("client"); setIsHost(false);
      setRoomInfo({ roomCode: code, deviceName: "host", devices: [], port, ip });
      setView("chat"); setError(""); setNotice("");
      return true;
    } catch { return false; }
  }

  async function joinRoom(room?: DiscoveredRoom) {
    if (busy) return;
    const code = (room?.roomCode || joinCode.trim().toUpperCase());
    const name = joinDeviceName.trim() || myDeviceName.trim() || "My Device";
    const pass = joinPassword.trim();
    if (!code) { setError("Enter a room code."); return; }
    localStorage.setItem(DEVICE_NAME_KEY, name); setMyDeviceName(name);
    setBusy("joining");

    // A password means a remote room - go straight to the relay, no Wi-Fi scan.
    if (pass && !room) {
      setError(""); setNotice("Connecting to the room...");
      try {
        const res = await invoke<{ authHash: string }>("remote_set_key", { password: pass, roomCode: code });
        connectRelay(`${RELAY_URL}/?room=${encodeURIComponent(code)}`, () => sendRelay("join_room", { roomCode: code, authHash: res.authHash }));
        // busy stays set until handleRelayEvent receives room_joined or error
      } catch (err) { setNotice(""); setError(String(err)); setBusy(""); }
      return;
    }

    // No password - it is a local room. Find it on the Wi-Fi.
    setError(""); setNotice(room ? "Connecting..." : "Looking for the room on your Wi-Fi...");
    try {
      // Reuse rooms a prior Scan already found; only re-sweep if needed.
      let target: DiscoveredRoom | null = room || foundRooms.find(r => r.roomCode.toUpperCase() === code) || null;
      if (!target) { try { const rooms = await discoverLan(); target = rooms.find(r => r.roomCode.toUpperCase() === code) || null; } catch {} }
      if (target) {
        const port = await resolvePort(target.ip, code, target.port);
        if (port > 0 && await joinLocalHost(target.ip, port, code, name)) return;
      }
      setNotice(""); setError("Could not find that room on your Wi-Fi. If it is a remote room, enter its password to join.");
    } finally { setBusy(""); }
  }

  // ── Messaging / files ──

  async function sendMessage(event: React.FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    if (transport === "relay") {
      try { const payload = await invoke<string>("remote_encrypt_text", { text }); sendRelay("message", { payload }); } catch { return; }
      addLocalMessage({ sender: "user", deviceName: myDeviceName || "Me", kind: "text", body: text });
    } else if (transport === "client") {
      try { await fetch(`http://${hostRef.current}/api/message?token=${encodeURIComponent(tokenRef.current)}&device=${encodeURIComponent(myDeviceName || "Me")}`, { method: "POST", body: text }); } catch {}
      await refreshMessages();
    } else {
      try { await invoke<LinkMessage>("send_text", { text, deviceName: myDeviceName || "Me" }); } catch {}
      await refreshMessages();
    }
  }

  // Read a File's bytes as base64 using the browser, which works on every
  // platform - including Android, where the picker returns a content:// URI
  // that the Rust filesystem APIs cannot read.
  function fileToBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve((reader.result as string).split(",")[1] || "");
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  function chooseFiles() { fileInputRef.current?.click(); }

  async function onFilesPicked(event: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files || []);
    event.target.value = ""; // allow picking the same file again
    for (const file of files) {
      const name = file.name || "file";
      const mime = file.type || "application/octet-stream";
      try {
        if (transport === "relay") {
          if (file.size > REMOTE_MAX_BYTES) { setError(`${name} is over ${REMOTE_MAX_LABEL}, the limit for remote rooms.`); continue; }
          const b64 = await fileToBase64(file);
          const res = await invoke<{ payload: string; fileSize: number }>("remote_encrypt_bytes", { fileName: name, mime, dataBase64: b64 });
          sendRelay("file", { payload: res.payload, fileSize: res.fileSize });
          addLocalMessage({ sender: "user", deviceName: myDeviceName || "Me", kind: "file", body: `sent ${name}`, fileName: name, fileSize: res.fileSize, payload: res.payload });
        } else if (transport === "client") {
          const buf = await file.arrayBuffer(); // ArrayBuffer body keeps the request CORS-simple (no preflight)
          await fetch(`http://${hostRef.current}/api/upload?token=${encodeURIComponent(tokenRef.current)}&device=${encodeURIComponent(myDeviceName || "Me")}&name=${encodeURIComponent(name)}&mime=${encodeURIComponent(mime)}`, { method: "POST", body: buf });
        } else {
          const b64 = await fileToBase64(file);
          await invoke<LinkMessage>("share_file_bytes", { fileName: name, mime, dataBase64: b64, deviceName: myDeviceName || "Me" });
        }
      } catch (err) { setError(String(err)); }
    }
    if (transport !== "relay") await refreshMessages();
  }

  // Decrypt a received file to plaintext bytes (base64) in the webview. Used for
  // both inline preview and saving through the fs plugin (which can write the
  // Android content URI that the save dialog returns, where std::fs writes 0 bytes).
  async function getDecrypted(m: LinkMessage): Promise<{ b64: string; mime: string; name: string }> {
    if (transport === "relay") {
      if (!m.payload) throw new Error("no payload");
      const r = await invoke<{ base64: string; fileName: string; fileMime: string }>("remote_decrypt_base64", { payload: m.payload });
      return { b64: r.base64, mime: r.fileMime, name: r.fileName };
    }
    if (transport === "host") {
      const fileId = (m.downloadUrl || "").split("/").pop() || "";
      if (!fileId) throw new Error("no file id");
      const r = await invoke<{ base64: string; fileName: string; fileMime: string }>("host_file_base64", { fileId });
      return { b64: r.base64, mime: r.fileMime, name: r.fileName };
    }
    // client (LAN): fetch the ciphertext from the host, decrypt it in Rust.
    if (!m.downloadUrl) throw new Error("no url");
    const res = await fetch(`http://${hostRef.current}${m.downloadUrl}?token=${encodeURIComponent(tokenRef.current)}`, { cache: "no-store" });
    if (!res.ok) throw new Error("Could not download file.");
    const keyHex = res.headers.get("X-Encryption-Key-Hex") || "";
    const origName = res.headers.get("X-Original-Name") || m.fileName || "file";
    const buf = new Uint8Array(await res.arrayBuffer());
    let bin = ""; for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
    const cipherBase64 = btoa(bin);
    const r = await invoke<{ base64: string; fileMime: string }>("lan_decrypt_base64", { cipherBase64, keyHex, fileName: origName });
    return { b64: r.base64, mime: r.fileMime, name: origName };
  }

  async function saveFile(m: LinkMessage) {
    try {
      const { b64, name, mime } = await getDecrypted(m);
      const savePath = await save(saveTarget(name, mime));
      if (!savePath) return;
      await writeFile(savePath, base64ToBytes(b64));
      showToast(`Saved ${name}`);
    } catch (err) { setError(String(err)); }
  }

  async function openPreview(m: LinkMessage) {
    setPreviewBusy(true); setError("");
    try {
      const { b64, mime, name } = await getDecrypted(m);
      setPreview({ url: `data:${mime || "image/png"};base64,${b64}`, name, mime, b64 });
    } catch (err) { setError(String(err)); }
    setPreviewBusy(false);
  }

  // Decrypt an image message to a data URL for the inline thumbnail.
  async function loadImageUrl(m: LinkMessage): Promise<string> {
    const { b64, mime } = await getDecrypted(m);
    return `data:${mime || "image/png"};base64,${b64}`;
  }

  // Save the already-decrypted preview bytes (no re-fetch / re-decrypt).
  async function savePreview() {
    if (!preview) return;
    try {
      const savePath = await save(saveTarget(preview.name, preview.mime));
      if (!savePath) return;
      await writeFile(savePath, base64ToBytes(preview.b64));
      showToast(`Saved ${preview.name}`);
    } catch (err) { setError(String(err)); }
  }

  async function handleSaveConversation() { try { await invoke<SavedConversation>("save_conversation", { label: "" }); await refreshSavedConversations(); } catch {} }
  async function handleLoadConversation(conv: SavedConversation) { try { const loaded = await invoke<SavedConversation>("load_conversation", { id: conv.id }); setViewingSaved(loaded); closeDrawers(); } catch {} }
  async function handleDeleteConversation(id: string) { try { await invoke<void>("delete_conversation", { id }); if (viewingSaved?.id === id) setViewingSaved(null); await refreshSavedConversations(); } catch {} }
  async function handleClearMessages() {
    if (transport === "host") { try { await invoke<LinkMessage[]>("clear_messages"); await refreshMessages(); } catch {} }
    else { setMessages([]); messagesRef.current = []; }
  }
  function handleBackToLive() { setViewingSaved(null); }

  function leaveRoom() {
    if (transport === "relay" && wsRef.current) { sendRelay("leave"); wsRef.current.close(); wsRef.current = null; }
    remoteRoomReadyRef.current = false; relayCodeRef.current = "";
    invoke("remote_clear_key").catch(() => {});
    invoke("stop_local_hosting").catch(() => {}); // stop broadcasting when leaving
    hostRef.current = ""; tokenRef.current = "";
    localStorage.removeItem(ROOM_JOINED_KEY); localStorage.removeItem(ROOM_HOST_KEY); localStorage.removeItem(ROOM_TOKEN_KEY);
    setTransportPersist("host");
    closeDrawers();
    setView("lobby"); setMessages([]); messagesRef.current = []; setError("");
  }

  function getDevicesCount() {
    if (transport === "relay") return isHost ? "Hosting via relay" : "Joined via relay";
    if (transport === "client") return "Connected to host";
    return `${roomInfo?.devices.length || 1} device(s)`;
  }

  // Footer links, reused in the chat footer and the info popup.
  const footerLinkEls = (
    <>
      {/* Android, during the trial: opens the buy page (it has Restore Purchases too). */}
      {lic.canBuy && <>
        <a className="link-buy" href="#" onClick={e => { e.preventDefault(); setShowInfo(false); closeDrawers(); lic.openOffer(); }}>Buy SideWire</a>
        <span className="sep">|</span>
      </>}
      {/* Mac App Store: Restore Purchases in every state; the answer opens in an alert. */}
      {apple.storeBuild && <>
        <a className="link-report" href="#" onClick={async e => { e.preventDefault(); await apple.restore(false); refreshEntitlement(); }}>Restore Purchases</a>
        <span className="sep">|</span>
      </>}
      <a className="link-report" href="https://support.eeriegoesd.com/report-issue/sidewire" onClick={openExternal("https://support.eeriegoesd.com/report-issue/sidewire")}>Report Issue</a>
      <span className="sep">|</span>
      <a className="link-feedback" href="https://support.eeriegoesd.com/community/sidewire" onClick={openExternal("https://support.eeriegoesd.com/community/sidewire")}>Discussions</a>
      <span className="sep">|</span>
      <a className="link-feature" href="https://support.eeriegoesd.com/suggest-feature/sidewire" onClick={openExternal("https://support.eeriegoesd.com/suggest-feature/sidewire")}>Suggest Feature</a>
      <span className="sep">|</span>
      {IS_ANDROID && remoteEntitled && <>
        <a className="link-report" href="#" onClick={e => { e.preventDefault(); manageRemote(); }}>Manage Subscription</a>
        <span className="sep">|</span>
      </>}
      <a className="link-report" href="https://eeriegoesd.com/privacy/sidewire/" onClick={openExternal("https://eeriegoesd.com/privacy/sidewire/")}>Privacy</a>
      <span className="sep">|</span>
      <span className="footer-madeby">Made by <a className="link-eerie" href="https://eeriegoesd.com" onClick={openExternal("https://eeriegoesd.com")}>EERIE</a></span>
      <span className="sep">|</span>
      <a className="link-coffee" href="https://buymeacoffee.com/eeriegoesd" onClick={openExternal("https://buymeacoffee.com/eeriegoesd")}>Support This Project</a>
    </>
  );

  // Info button + popup shown on the lobby / create / join screens.
  const infoOverlay = (
    <>
      <button type="button" className="info-fab" onClick={() => setShowInfo(true)} title="About SideWire" aria-label="About SideWire"><Info size={18} /></button>
      {showInfo && (
        <div className="info-modal-backdrop" onClick={() => setShowInfo(false)}>
          <div className="info-modal" onClick={e => e.stopPropagation()}>
            <button type="button" className="info-modal-close" onClick={() => setShowInfo(false)} aria-label="Close"><X size={18} /></button>
            <div className="brand-title" style={{ justifyContent: "center" }}><Terminal size={24} /><span>{APP_NAME}</span></div>
            <div className="info-version">Version {appVersion || "..."}</div>
            <div className="info-links footer-links">{footerLinkEls}</div>
          </div>
        </div>
      )}
    </>
  );

  // PAYWALL, Mac (App Store Remote subscription): one page covering the window,
  // laid out as app_related/apple/paywall_layout.txt says, in two columns. Put
  // on document.body so it also covers the trial bar.
  if (showPaywall && IS_MAC) {
    const planPrice = remotePlan === "yearly" ? paywallYearlyPrice : paywallPrice;
    const per = remotePlan === "yearly" ? "a year" : "a month";
    const plans: { id: "monthly" | "yearly"; name: string; price: string; renews: string }[] = [
      { id: "monthly", name: "Monthly", price: paywallPrice, renews: "Renews every month until you cancel." },
      { id: "yearly", name: "Yearly", price: paywallYearlyPrice, renews: "Renews every year until you cancel." },
    ];
    return createPortal(
      <div className="buy-page mac" role="dialog" aria-modal="true">
        <button type="button" className="buy-page-close" onClick={closeRemoteMac} title="Not Now" aria-label="Not Now">✕</button>
        <div className="buy-mac">
          <div className="buy-mac-left">
            <div className="buy-page-icon"><SideWireMark /></div>
            <h2 className="buy-page-title">SideWire Remote</h2>
            <p className="buy-page-line">Rooms over the internet, end-to-end encrypted.</p>
            <ul className="buy-page-benefits">
              <li><span className="buy-page-tick">✓</span>Rooms that work from anywhere</li>
              <li><span className="buy-page-tick">✓</span>Encrypted on your device</li>
              <li><span className="buy-page-tick">✓</span>The relay can't read your files</li>
              <li><span className="buy-page-tick">✓</span>Every room has a password</li>
            </ul>
          </div>
          <div className="buy-mac-right">
            <div className="buy-page-plans" role="radiogroup" aria-label="Plan">
              {plans.filter(p => p.price).map(p => (
                <button key={p.id} type="button" role="radio" aria-checked={remotePlan === p.id}
                  className={`buy-page-price buy-page-plan-option${remotePlan === p.id ? " selected" : ""}`}
                  onClick={() => setRemotePlan(p.id)} disabled={paywallBusy}>
                  <span className="buy-page-plan">{p.name}</span>
                  <strong>{p.price}</strong>
                  <span className="buy-page-paid">{p.renews}</span>
                </button>
              ))}
            </div>
            <p className={`buy-page-msg${remoteMsg?.note ? " note" : ""}`} aria-live="polite">{remoteMsg?.text || ""}</p>
            <button type="button" className="buy-page-main" onClick={() => subscribeRemoteMac(remotePlan)} disabled={paywallBusy}>
              {planPrice ? `Subscribe for ${planPrice} ${per}` : "Subscribe"}
            </button>
            <p className="buy-page-small">Renews automatically. Cancel any time in your Apple ID's subscription settings.</p>
            <button type="button" className="buy-page-restore" onClick={restoreRemoteMac} disabled={paywallBusy}>Restore Purchases</button>
            <p className="buy-page-links">
              <a href={APPLE_EULA_URL} onClick={openExternal(APPLE_EULA_URL)}>Terms of Use</a>
              <span aria-hidden="true">·</span>
              <a href={PRIVACY_URL} onClick={openExternal(PRIVACY_URL)}>Privacy Policy</a>
            </p>
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  // PAYWALL (Android Remote subscription)
  if (showPaywall) return (
    <main className={`lobby-center theme-${theme}`}>
      <div className="lobby-card">
        <div className="brand-title" style={{ justifyContent: "center" }}><Lock size={26} /><span>Remote rooms</span></div>
        <p className="lobby-desc">Local rooms on the same Wi-Fi need no subscription. Hosting a room over the internet uses our relay - unlock Remote hosting:</p>
        <button className="lobby-btn lobby-btn-primary" onClick={() => subscribeRemote("monthly")} disabled={paywallBusy}><Lock size={18} /><span>{paywallBusy ? "Processing..." : paywallPrice ? `Monthly - ${paywallPrice}/month` : "Monthly"}</span></button>
        <button className="lobby-btn lobby-btn-primary" onClick={() => subscribeRemote("yearly")} disabled={paywallBusy}><Lock size={18} /><span>{paywallBusy ? "Processing..." : paywallYearlyPrice ? `Yearly - ${paywallYearlyPrice}/year` : "Yearly"}</span>{yearlyDiscountPct > 0 && <span className="save-badge">{yearlyDiscountPct}% off</span>}</button>
        <button className="lobby-btn" onClick={restorePurchase} disabled={paywallBusy}><span>Restore purchase</span></button>
        <button className="lobby-btn" onClick={() => { setShowPaywall(false); setError(""); }} disabled={paywallBusy}><X size={18} /><span>Not now</span></button>
        <p className="create-hint" style={{ fontSize: 12, opacity: 0.6, marginTop: 10 }}>Renews automatically until you cancel. Cancel any time in {IS_HUAWEI ? "AppGallery" : IS_AMAZON ? "your Amazon account" : IS_ANDROID ? "Google Play" : "your Microsoft account"}.</p>
        {error && <div className="error-line" style={{ marginTop: 12 }}>{error}</div>}
      </div>
    </main>
  );

  // LOBBY
  if (view === "lobby") return (
    <main className={`lobby-center theme-${theme}`}>
      {infoOverlay}
      <div className="lobby-card">
        <div className="brand-title" style={{ justifyContent: "center" }}><Terminal size={28} /><span>{APP_NAME}</span></div>
        <p className="lobby-desc">Send notes and files between your devices - locally over Wi-Fi, or anywhere with end-to-end encryption. No accounts.</p>
        <div className="lobby-buttons">
          <button className="lobby-btn lobby-btn-primary" onClick={createRoom} disabled={busy === "creating"}><Users size={20} /><span>{busy === "creating" ? "Creating..." : "Create Room"}</span></button>
          <button className="lobby-btn" onClick={() => { setNotice(""); setError(""); setView("join"); }} disabled={!!busy}><Link2 size={20} /><span>Join Room</span></button>
        </div>
        <ThemeToggle theme={theme} onToggleTheme={onToggleTheme} />
        {error && <div className="error-line" style={{ marginTop: 12 }}>{error}</div>}
      </div>
    </main>
  );

  // CREATE ROOM
  if (view === "create") return (
    <main className={`lobby-center theme-${theme}`}>
      {infoOverlay}
      <div className="lobby-card">
        <h2 className="create-title"><Terminal size={22} />Your Room</h2>
        <div className="room-code-display">
          <span className="room-code-text">{roomInfo?.roomCode || "Loading..."}</span>
          <button className="copy-code-btn" onClick={copyRoomCode} title="Copy room code"><Clipboard size={18} /><span>{copied ? "Copied" : "Copy"}</span></button>
        </div>
        <p className="create-hint">Share this code with others so they can join.</p>
        <div className="join-form-fields">
          <label>Your Name (how others see you)</label>
          <input value={myDeviceName} onChange={e => setMyDeviceName(e.target.value)} placeholder="e.g. My PC" className="lobby-name-input" />
        </div>
        {remoteOffered && <div className="room-mode-toggle">
          <button className={`lobby-btn mode-btn ${roomMode === "local" ? "lobby-btn-primary" : ""}`} onClick={() => chooseCreateMode("local")}><span className="mode-btn-main">Local</span><span className="mode-btn-sub">(same Wi-Fi)</span></button>
          <button className={`lobby-btn mode-btn ${roomMode === "remote" ? "lobby-btn-primary" : ""}`} onClick={() => chooseCreateMode("remote")}><span className="mode-btn-main">Remote</span><span className="mode-btn-sub">(anywhere)</span></button>
        </div>}
        <div className="mode-caption-row" style={remoteOffered ? undefined : { gridTemplateColumns: "1fr" }}>
          <span>Files up to {LOCAL_MAX_LABEL}</span>
          {remoteOffered && <span>Files up to {REMOTE_MAX_LABEL}</span>}
        </div>
        {roomMode === "local" ? (
          <>
            <div className="create-ip-row"><span className="create-ip-label">Your IP:</span><span className="create-ip-value">{roomInfo?.ip || "..."}</span></div>
            <p className="create-hint" style={{ fontSize: 12, opacity: 0.6 }}>Other devices on the same Wi-Fi can find this room and connect directly. Stays on your local network.</p>
          </>
        ) : (
          <>
            <div className="room-password-row">
              <input value={roomPassword} onChange={e => setRoomPassword(e.target.value)} placeholder="Room password (required)" className="lobby-name-input" type="password" />
            </div>
            <p className="create-hint" style={{ fontSize: 12, opacity: 0.6 }}>Works anywhere through our relay. Messages and files are end-to-end encrypted with this password - the relay only forwards ciphertext and cannot read them. Share the password securely; without it the room cannot be joined or decrypted.</p>
            <p className="create-hint" style={{ fontSize: 11, opacity: 0.45, marginTop: -6 }}>The relay processes your IP address to route the connection. See <a href="https://eeriegoesd.com/privacy/sidewire/" onClick={openExternal("https://eeriegoesd.com/privacy/sidewire/")} style={{ color: "#6db3ff" }}>Privacy policy</a>.</p>
          </>
        )}
        <button className="lobby-btn lobby-btn-primary" onClick={openRoom} disabled={busy === "opening"} style={{ marginTop: 8 }}><Send size={18} /><span>{busy === "opening" ? "Opening..." : "Open Room"}</span></button>
        <button className="lobby-btn" onClick={cancelCreate} disabled={busy === "opening"} style={{ marginTop: 4 }}><X size={18} /><span>Cancel</span></button>
        {error && <div className="error-line" style={{ marginTop: 12 }}>{error}</div>}
      </div>
    </main>
  );

  // JOIN ROOM
  if (view === "join") return (
    <main className={`lobby-center theme-${theme}`}>
      {infoOverlay}
      <div className="lobby-card">
        <h2 className="create-title"><Link2 size={22} />Join a Room</h2>
        <button className="lobby-btn lobby-btn-primary" onClick={scanNetwork} disabled={scanning || !!busy}><span>{scanning ? "Scanning..." : "Scan for rooms on this network"}</span></button>
        {notice && <div className="notice-line">{notice}</div>}
        {foundRooms.length > 0 && <div className="found-rooms">
          <p style={{ color: "rgba(255,255,255,0.6)", fontSize: 13, margin: "8px 0 4px" }}>Found rooms:</p>
          {foundRooms.map(r => (
            <button key={r.roomCode} className="lobby-btn" onClick={() => joinRoom(r)} disabled={!!busy} style={{ width: "100%", marginBottom: 4, justifyContent: "space-between" }}>
              <span><Users size={16} /> {r.roomCode}</span>
              <span style={{ fontSize: 12, opacity: 0.6 }}>{busy === "joining" ? "Joining..." : r.ip}</span>
            </button>
          ))}
        </div>}
        <div className="join-separator"><span>or enter code manually</span></div>
        <div className="join-form-fields">
          <label>Room Code</label>
          <input value={joinCode} onChange={e => setJoinCode(e.target.value.toUpperCase())} placeholder="e.g. 7K2Q9X" className="lobby-name-input" />
          <label style={{ marginTop: 10 }}>Password (only for remote rooms)</label>
          <input value={joinPassword} onChange={e => setJoinPassword(e.target.value)} placeholder="leave blank for local rooms" className="lobby-name-input" type="password" />
          <label style={{ marginTop: 10 }}>Your Name (how others see you)</label>
          <input value={joinDeviceName} onChange={e => setJoinDeviceName(e.target.value)} placeholder="Tap to type your name, e.g. My Phone" className="lobby-name-input" />
        </div>
        <button className="lobby-btn lobby-btn-primary" onClick={() => joinRoom()} disabled={busy === "joining"}><Link2 size={18} /><span>{busy === "joining" ? "Joining..." : "Join Room"}</span></button>
        <button className="lobby-btn" onClick={() => { setNotice(""); setError(""); setView("lobby"); }}><X size={18} /><span>Back</span></button>
        {error && <div className="error-line" style={{ marginTop: 12 }}>{error}</div>}
      </div>
    </main>
  );

  // CHAT VIEW
  const code = roomInfo?.roomCode || localStorage.getItem(ROOM_CODE_KEY) || "...";
  const connectionLabel = transport === "relay" ? "Connected via relay (encrypted)" : transport === "client" ? "Connected to host" : `Host: ${roomInfo?.deviceName || "..."}`;
  const ipLine = transport === "host" ? (roomInfo?.ip ? `Your IP: ${roomInfo.ip}` : "") : transport === "client" ? (hostRef.current ? `Host: ${hostRef.current}` : "") : "";
  const privacyNote = transport === "relay"
    ? "End-to-end encrypted with your room password. Our relay only forwards ciphertext - it cannot read your messages or files."
    : "Stays on your local network. No account, no cloud.";
  const maxFileLabel = transport === "relay" ? REMOTE_MAX_LABEL : LOCAL_MAX_LABEL;
  return (
    <main className={`app-shell theme-${theme}${leftOpen ? " left-open" : ""}${rightOpen ? " right-open" : ""}`} onTouchStart={onChatTouchStart} onTouchEnd={onChatTouchEnd}>
      {(leftOpen || rightOpen) && <div className="drawer-backdrop" onClick={closeDrawers} />}
      {previewBusy && !preview && <div className="preview-backdrop"><div className="preview-loading">Opening...</div></div>}
      {preview && (
        <div className="preview-backdrop" onClick={() => setPreview(null)}>
          <div className="preview-modal" onClick={e => e.stopPropagation()}>
            <button type="button" className="preview-close" onClick={() => setPreview(null)} aria-label="Close"><X size={20} /></button>
            {preview.mime.startsWith("image/")
              ? <img className="preview-img" src={preview.url} alt={preview.name} />
              : <div className="preview-noimg"><FileText size={44} /></div>}
            <div className="preview-name">{preview.name}</div>
            <div className="preview-actions">
              <button type="button" className="lobby-btn lobby-btn-primary" onClick={savePreview}><Download size={16} /><span>Save</span></button>
            </div>
          </div>
        </div>
      )}
      {toast && <div className="toast"><Check size={16} /><span>{toast}</span></div>}
      <button type="button" className="swipe-hint swipe-hint-left" onClick={() => { setRightOpen(false); setLeftOpen(true); }} aria-label="Open links and help"><ChevronRight size={15} /></button>
      <button type="button" className="swipe-hint swipe-hint-right" onClick={() => { setLeftOpen(false); setRightOpen(true); }} aria-label="Open room and saved conversations"><ChevronLeft size={15} /></button>
      <aside className="terminal-rail" aria-label="Room info">
        <div className="brand-block"><div className="terminal-header">{BRAND_PROMPT}</div><div className="brand-title"><Terminal size={20} /><span>{APP_NAME}</span></div></div>
        <div className="connection-card">
          <div className="connection-light connected" />
          <div><strong>Room: {code}</strong><span>{connectionLabel}</span>{ipLine && <span>{ipLine}</span>}</div>
        </div>
        <div className="room-code-sidebar">
          <div className="rail-conversations-header"><Users size={14} /><span>Room Code</span></div>
          <div className="room-code-sidebar-value">{code}</div>
          <div className="room-code-note">Max file size: {maxFileLabel}</div>
          <button className="copy-code-sidebar" onClick={copyRoomCode}><Clipboard size={14} /><span>{copied ? "Copied" : "Copy"}</span></button>
        </div>
        <div className="rail-conversations">
          <div className="rail-conversations-header"><History size={14} /><span>Saved conversations</span></div>
          <div className="rail-conversations-list">
            {savedConversations.length === 0 && <div className="rail-conversations-empty">No saved conversations yet.</div>}
            {savedConversations.map(conv => (
              <div key={conv.id} className={`rail-conversation-item ${viewingSaved?.id === conv.id ? "active" : ""}`} onClick={() => handleLoadConversation(conv)}>
                <div className="rail-conversation-info"><strong>{conv.label}</strong><span>{conv.messages.length} messages</span></div>
                <button type="button" className="rail-conversation-delete" onClick={e => { e.stopPropagation(); handleDeleteConversation(conv.id); }} title="Delete"><Trash2 size={12} /></button>
              </div>
            ))}
          </div>
        </div>
        <div className="privacy-note"><ShieldCheck size={17} /><span>{privacyNote}</span></div>
      </aside>
      <section className="transfer-workspace">
        <header className="transfer-topbar">
          <div className="peer-heading">
            <button type="button" className="drawer-toggle drawer-toggle-left" onClick={() => { setRightOpen(false); setLeftOpen(true); }} aria-label="Open links and help" title="Links & help"><Menu size={20} /></button>
            <span className="status-dot linked" />
            <div><h1>{viewingSaved ? viewingSaved.label : `Room: ${code}`}</h1><p>{viewingSaved ? "Viewing saved conversation" : getDevicesCount()}</p></div>
          </div>
          <div className="top-actions">
            {!viewingSaved && <button type="button" className="save-button" onClick={handleSaveConversation} title="Save conversation"><Bookmark size={17} /><span>Save</span></button>}
            {!viewingSaved && messages.length > 0 && <button type="button" className="clear-button" onClick={handleClearMessages} title="Clear messages"><Trash2 size={17} /><span>Clear</span></button>}
            {viewingSaved && <button type="button" className="disconnect-button" onClick={handleBackToLive}><X size={17} /><span>Back to live</span></button>}
            <ThemeToggle theme={theme} onToggleTheme={onToggleTheme} />
            <button type="button" className="disconnect-button" onClick={leaveRoom}><LogOut size={17} /><span>Leave Room</span></button>
            <button type="button" className="drawer-toggle drawer-toggle-right" onClick={() => { setLeftOpen(false); setRightOpen(true); }} aria-label="Open room info" title="Room & saved"><Users size={20} /></button>
          </div>
        </header>
        <div className="workspace-grid panel-hidden">
          <MessageTranscript messages={viewingSaved ? viewingSaved.messages : messages} onSaveFile={viewingSaved ? undefined : saveFile} onPreview={viewingSaved ? undefined : openPreview} getImageUrl={viewingSaved ? undefined : loadImageUrl} selfName={myDeviceName || "Me"} />
        </div>
        <form className="composer" onSubmit={sendMessage}>
          <input ref={fileInputRef} type="file" multiple onChange={onFilesPicked} style={{ display: "none" }} />
          <button type="button" className="icon-button" onClick={chooseFiles} title="Send files"><Paperclip size={18} /></button>
          <input value={draft} onChange={e => setDraft(e.target.value)} placeholder="Send a message" autoComplete="off" />
          <button type="submit" className="send-button" title="Send"><Send size={18} /><span>Send</span></button>
        </form>
        <footer className="global-footer">
          <span className="footer-version">{appVersion ? `v${appVersion}` : ""}</span>
          <div className="footer-drawer-title">Help &amp; Links</div>
          <div className="footer-links">{footerLinkEls}</div>
        </footer>
      </section>
    </main>
  );
}

export default App;
