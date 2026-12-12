/**
 * Zero-Knowledge End-to-End Encrypted Florida Ch. 718 Condo Vault Frontend
 * Works identically on:
 *   1) Live Node Backend (`http://localhost:4178`)
 *   2) Static HTTPS Demo (`https://michaelbrunet-bit.github.io/florida-condo-vault/`)
 *
 * Security Invariants:
 * - Split PBKDF2-HMAC-SHA256 (210,000 iterations): First 256 bits = KEK (never leaves browser RAM);
 *   Second 256 bits = Login Auth Token.
 * - Association 256-bit AES-GCM DEKs are unwrapped exclusively inside browser RAM and wiped on Lock.
 * - Pre-encryption § 718.111(12)(c) PII/SSN scan runs locally in browser RAM before AES-256-GCM encryption.
 */

const BRAND_STORAGE_KEY = "fl718_whitelabel_branding_v1";

const DEFAULT_BRANDING = {
  pmFirm: "Gulf Coast Community Management LLC",
  coa1Name: "Perdido Bay Breeze Condominium Association, Inc.",
  coa1Units: 48,
  coa2Name: "Santa Rosa Sound Towers Condominium, Inc.",
  coa2Units: 84,
};

let runtime = {
  isStaticMode: false,
  staticDb: null,
  staticMemoryBlobs: new Map(), // docId -> Uint8Array (for newly encrypted uploads in static demo mode)
  accountsDirectory: [],
  sessionToken: null,
  currentUser: null,
  unwrappedDeks: new Map(), // assocId -> CryptoKey (RAM only — wiped on Lock!)
  selectedAssocId: null,
  selectedCategory: "ALL",
  vaultPayload: null,
  decryptedDocs: [],
  decryptedAudits: [],
  syntheticPlainBytes: null,
  syntheticFilename: null,
};

// ============================================================================
// WEBCRYPTO & ENCODING HELPERS
// ============================================================================
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(uint8) {
  const buf = await crypto.subtle.digest("SHA-256", uint8);
  return bytesToHex(new Uint8Array(buf));
}

async function deriveSplitPbkdf2(password, saltBase64, iterations) {
  const salt = b64ToBytes(saltBase64);
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
      baseKey,
      512
    )
  );
  const kek = await crypto.subtle.importKey(
    "raw",
    bits.slice(0, 32),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
  const authTokenBytes = bits.slice(32, 64);
  return {
    kek,
    authTokenHex: bytesToHex(authTokenBytes),
    authVerifierHex: await sha256Hex(authTokenBytes),
  };
}

async function aesGcmDecryptBytes(cryptoKey, combinedBytes) {
  const iv = combinedBytes.slice(0, 12);
  const ct = combinedBytes.slice(12);
  const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, cryptoKey, ct);
  return new Uint8Array(plainBuf);
}

async function aesGcmEncryptBytes(cryptoKey, plainBytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, plainBytes));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv, 0);
  out.set(ct, 12);
  return out;
}

// ============================================================================
// CLIENT-SIDE § 718.111(12)(c) PII / SSN GUARDRAIL (RUNS BEFORE ENCRYPTION!)
// ============================================================================
function scanPlaintextForPii(title, plainBytes) {
  const sample = `${title}\n${new TextDecoder("latin1").decode(plainBytes.slice(0, 250000))}`;
  const findings = [];
  if (/\b\d{3}-\d{2}-\d{4}\b/.test(sample)) {
    findings.push("Detected SSN pattern (XXX-XX-XXXX) — prohibited under § 718.111(12)(c)5, F.S.");
  }
  if (/\b(attorney[- ]client privileged|work product confidential)\b/i.test(sample)) {
    findings.push("Detected 'Attorney-Client Privileged' marker — exempt under § 718.111(12)(c)1, F.S.");
  }
  if (/\b(unit delinquency aging|owner medical record|ada accommodation medical|personnel disciplinary)\b/i.test(sample)) {
    findings.push("Detected restricted medical, personnel, or individual unit delinquency terms (§ 718.111(12)(c)3–4).");
  }
  return findings;
}

// ============================================================================
// IN-BROWSER PKZIP BUILDER FOR DECRYPTED HB 913 20-DAY TURNOVER ARCHIVE
// ============================================================================
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildClientZip(entries) {
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const dataBytes = e.data instanceof Uint8Array ? e.data : enc.encode(String(e.data));
    const crc = crc32(dataBytes);

    const lh = new DataView(new ArrayBuffer(30 + nameBytes.length));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true);
    lh.setUint16(8, 0, true);
    lh.setUint16(12, 0x5821, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, dataBytes.length, true);
    lh.setUint32(22, dataBytes.length, true);
    lh.setUint16(26, nameBytes.length, true);
    new Uint8Array(lh.buffer).set(nameBytes, 30);

    const ch = new DataView(new ArrayBuffer(46 + nameBytes.length));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(14, 0x5821, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, dataBytes.length, true);
    ch.setUint32(24, dataBytes.length, true);
    ch.setUint16(28, nameBytes.length, true);
    ch.setUint32(42, offset, true);
    new Uint8Array(ch.buffer).set(nameBytes, 46);

    localParts.push(new Uint8Array(lh.buffer), dataBytes);
    centralParts.push(new Uint8Array(ch.buffer));
    offset += lh.byteLength + dataBytes.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, centralSize, true);
  eocd.setUint32(16, offset, true);

  return new Blob([...localParts, ...centralParts, new Uint8Array(eocd.buffer)], {
    type: "application/zip",
  });
}

// ============================================================================
// WHITE-LABEL BRANDING (STORED STRICTLY IN BROWSER LOCALSTORAGE)
// ============================================================================
function getBranding() {
  let base = { ...DEFAULT_BRANDING };
  try {
    const raw = localStorage.getItem(BRAND_STORAGE_KEY);
    if (raw) base = { ...base, ...JSON.parse(raw) };
  } catch {
    // ignore storage errors
  }
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("pm")) base.pmFirm = params.get("pm").slice(0, 120);
    if (params.get("coa1")) base.coa1Name = params.get("coa1").slice(0, 140);
    if (params.get("units1")) base.coa1Units = Math.max(25, Math.min(5000, Number(params.get("units1")) || 48));
    if (params.get("coa2")) base.coa2Name = params.get("coa2").slice(0, 140);
    if (params.get("units2")) base.coa2Units = Math.max(25, Math.min(5000, Number(params.get("units2")) || 84));
  } catch {
    // ignore URL parse errors
  }
  return base;
}

function applyBrandingToAssoc(assoc) {
  if (!assoc) return null;
  const b = getBranding();
  if (assoc.id === "perdido-bay-breeze") {
    return {
      ...assoc,
      name: b.coa1Name,
      unitCount: Number(b.coa1Units) || assoc.unitCount,
      managementLabel: `Administered with ${b.pmFirm} • ${Number(b.coa1Units) || assoc.unitCount} Units`,
    };
  }
  if (assoc.id === "santa-rosa-towers") {
    return {
      ...assoc,
      name: b.coa2Name,
      unitCount: Number(b.coa2Units) || assoc.unitCount,
      managementLabel: `CAM Zero-Knowledge Tier ($35/mo) • ${b.pmFirm} • ${Number(b.coa2Units) || assoc.unitCount} Units`,
    };
  }
  return assoc;
}

// ============================================================================
// DUAL TRANSPORT (LIVE NODE API OR STATIC GITHUB PAGES ENCRYPTED MANIFEST)
// ============================================================================
const STATIC_CATEGORIES = [
  { code: "GOVERNING_DOCS", label: "Governing Documents & Rules", statute: "§ 718.111(12)(g)2.a–b", retention: "Permanent", ruleSummary: "Recorded Declaration, Bylaws, Articles, Rules & Amendments." },
  { code: "BUDGETS_FINANCIALS", label: "Budgets & Financial Reports", statute: "§ 718.111(12)(g)2.c–d", retention: "7+ Years", ruleSummary: "Adopted annual budget, proposed budget & monthly income/expense reports." },
  { code: "MEETING_AGENDAS", label: "Meeting Notices & Agendas", statute: "§ 718.111(12)(g)2.e", retention: "Permanent ($0 Extra)", ruleSummary: "14-day Owner/Budget advance notices & 48-hour Board meeting agendas." },
  { code: "MEETING_MINUTES", label: "Approved Minutes & Video Links", statute: "§ 718.111(12)(g)2.e & HB 913", retention: "12-Mo + Permanent", ruleSummary: "Preceding 12-month front view + permanent archive & video meeting links." },
  { code: "CONTRACTS_BIDS", label: "Executory Contracts & Vendor Bids", statute: "§ 718.111(12)(g)2.f–g", retention: "1–7 Years", ruleSummary: "Current contracts & summaries of vendor bids over the past 12 months." },
  { code: "SIRS_INSPECTIONS", label: "SIRS, Milestone Inspections & Permits", statute: "§ 718.111(12)(g)2.h–j", retention: "15+ Yrs / Permanent", ruleSummary: "Structural Integrity Reserve Study (SIRS), Milestone reports & permits." },
];

function evaluateClockClient(doc) {
  const uploaded = new Date(doc.uploadedAt);
  const created = doc.recordCreatedDate ? new Date(`${doc.recordCreatedDate}T00:00:00Z`) : uploaded;
  const daysToUpload = Math.max(0, Math.floor((uploaded - created) / 86400000));
  if (doc.noticeRule === "OWNER_MEETING_14_DAY" && doc.meetingDate) {
    const daysAdv = Math.floor((new Date(`${doc.meetingDate}T23:59:59Z`) - uploaded) / 86400000);
    return { compliant: daysAdv >= 14, badge: daysAdv >= 14 ? `Compliant (${daysAdv}d >= 14d rule)` : `Late (${daysAdv}d < 14d)` };
  }
  if (doc.noticeRule === "BOARD_MEETING_48_HR" && doc.meetingDate) {
    const hrsAdv = Math.floor((new Date(`${doc.meetingDate}T23:59:59Z`) - uploaded) / 3600000);
    return { compliant: hrsAdv >= 48, badge: hrsAdv >= 48 ? `Compliant (${Math.floor(hrsAdv / 24)}d >= 48h rule)` : `Late (${hrsAdv}h < 48h)` };
  }
  return { compliant: daysToUpload <= 30, badge: daysToUpload <= 30 ? `Compliant (${daysToUpload}d <= 30d rule)` : `Past 30d (${daysToUpload}d)` };
}

async function initTransport() {
  try {
    const res = await fetch("./api/auth/accounts", { cache: "no-store" });
    if (res.ok && (res.headers.get("content-type") || "").includes("application/json")) {
      const data = await res.json();
      runtime.isStaticMode = false;
      runtime.accountsDirectory = data.accounts;
      return;
    }
  } catch {
    // Fall back cleanly to static HTTPS GitHub Pages mode
  }
  const staticRes = await fetch("./static_vault_manifest.json", { cache: "no-store" });
  runtime.staticDb = await staticRes.json();
  runtime.isStaticMode = true;
  runtime.accountsDirectory = runtime.staticDb.users.map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    kdf: u.kdf,
  }));
}

async function authenticateAccount(emailInput, passwordInput) {
  const email = emailInput.trim().toLowerCase();
  const acct = runtime.accountsDirectory.find((a) => a.email.toLowerCase() === email);
  if (!acct) throw new Error("Account not recognized.");

  const { kek, authTokenHex, authVerifierHex } = await deriveSplitPbkdf2(
    passwordInput,
    acct.kdf.saltBase64,
    acct.kdf.iterations
  );

  let userRecord = null;
  if (!runtime.isStaticMode) {
    const res = await fetch("./api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, authTokenHex }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || "Authentication rejected.");
    runtime.sessionToken = body.sessionToken;
    userRecord = body.user;
  } else {
    const dbUser = runtime.staticDb.users.find((u) => u.email.toLowerCase() === email);
    if (!dbUser || dbUser.serverAuthVerifierHex !== authVerifierHex) {
      throw new Error("Invalid passphrase — PBKDF2 cryptographic verifier mismatch.");
    }
    runtime.sessionToken = `static-session-${Date.now()}`;
    userRecord = dbUser;
  }

  // Unwrap every Association DEK envelope this user holds using their in-RAM KEK
  const deks = new Map();
  for (const [assocId, envB64] of Object.entries(userRecord.keyEnvelopes || {})) {
    const rawDekBytes = await aesGcmDecryptBytes(kek, b64ToBytes(envB64));
    const dekKey = await crypto.subtle.importKey(
      "raw",
      rawDekBytes,
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"]
    );
    deks.set(assocId, dekKey);
  }

  runtime.currentUser = userRecord;
  runtime.unwrappedDeks = deks;
  runtime.selectedAssocId = userRecord.assocIds[0] || null;
}

async function loadVaultForSelectedAssoc() {
  if (!runtime.currentUser) return;
  let payload;
  if (!runtime.isStaticMode) {
    const qs = runtime.selectedAssocId ? `?assocId=${encodeURIComponent(runtime.selectedAssocId)}` : "";
    const res = await fetch(`./api/vault${qs}`, {
      headers: { Authorization: `Bearer ${runtime.sessionToken}` },
    });
    if (!res.ok) throw new Error("Vault session expired.");
    payload = await res.json();
  } else {
    const u = runtime.currentUser;
    const vis = runtime.staticDb.associations.filter((a) => u.assocIds.includes(a.id));
    const selId = runtime.selectedAssocId && u.assocIds.includes(runtime.selectedAssocId)
      ? runtime.selectedAssocId
      : vis[0]?.id;
    const hasEnv = Boolean(u.keyEnvelopes?.[selId]);
    const isAdmin = hasEnv && ["BOARD_ADMIN", "CAM_ADMIN", "CLERK_ADMIN"].includes(u.role);
    payload = {
      categories: STATIC_CATEGORIES,
      visibleAssociations: vis,
      selectedAssociation: vis.find((a) => a.id === selId) || null,
      hasKeyEnvelope: hasEnv,
      encryptedDocuments: runtime.staticDb.documents
        .filter((d) => d.assocId === selId)
        .map((d) => ({ ...d, compliance: evaluateClockClient(d) }))
        .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)),
      encryptedAuditLog: isAdmin
        ? runtime.staticDb.auditLog
            .filter((l) => l.assocId === selId)
            .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
        : [],
    };
  }

  runtime.vaultPayload = payload;
  runtime.selectedAssocId = payload.selectedAssociation?.id || null;
  runtime.decryptedDocs = [];
  runtime.decryptedAudits = [];

  const dek = runtime.unwrappedDeks.get(runtime.selectedAssocId);
  if (dek) {
    for (const d of payload.encryptedDocuments) {
      const plainMetaBytes = await aesGcmDecryptBytes(dek, b64ToBytes(d.encryptedMetaBase64));
      const meta = JSON.parse(new TextDecoder().decode(plainMetaBytes));
      runtime.decryptedDocs.push({ ...d, ...meta });
    }
    for (const l of payload.encryptedAuditLog) {
      const plainLogBytes = await aesGcmDecryptBytes(dek, b64ToBytes(l.encryptedDetailBase64));
      const logMeta = JSON.parse(new TextDecoder().decode(plainLogBytes));
      runtime.decryptedAudits.push({ ...l, ...logMeta });
    }
  }
}

async function fetchRawCiphertextBytes(doc) {
  if (!runtime.isStaticMode) {
    const res = await fetch(`./api/ciphertext/${encodeURIComponent(doc.id)}`, {
      headers: { Authorization: `Bearer ${runtime.sessionToken}` },
    });
    if (!res.ok) throw new Error("Denied access to ciphertext.");
    return new Uint8Array(await res.arrayBuffer());
  }
  if (runtime.staticMemoryBlobs.has(doc.id)) {
    return runtime.staticMemoryBlobs.get(doc.id);
  }
  const res = await fetch(`./encrypted/${doc.encryptedPath}`, { cache: "no-store" });
  if (!res.ok) throw new Error("Encrypted .enc asset not found.");
  return new Uint8Array(await res.arrayBuffer());
}

// ============================================================================
// UI RENDERING & INTERACTIONS
// ============================================================================
function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}

function renderBrandStrings() {
  const b = getBranding();
  document.getElementById("brand-pm-hero").textContent = b.pmFirm;
  document.getElementById("header-pm-pill").textContent = `MANAGED WITH ${b.pmFirm.toUpperCase()}`;
  if (runtime.currentUser && runtime.vaultPayload) {
    renderVaultDashboard();
  }
}

function updateStorageMath() {
  const meetings = Math.max(1, Number(document.getElementById("calc-meetings").value || 15));
  const years = Math.max(1, Number(document.getElementById("calc-years").value || 10));
  const pdfCount = meetings * 2 * years;
  const mb = pdfCount * 0.45;
  const r2Monthly = (mb / 1024) * 0.0185;
  document.getElementById("calc-output").textContent =
    `${pdfCount.toLocaleString()} encrypted Agenda & Minutes PDFs (${mb.toFixed(0)} MB) = $${r2Monthly.toFixed(4)}/month on Cloudflare R2 ($0.00 extra cost!)`;
}

function renderVaultDashboard() {
  const p = runtime.vaultPayload;
  const u = runtime.currentUser;
  if (!p || !u) return;

  const rawAssoc = p.selectedAssociation;
  const assoc = applyBrandingToAssoc(rawAssoc);
  const dek = runtime.unwrappedDeks.get(assoc.id);
  const isAdmin = Boolean(dek) && ["BOARD_ADMIN", "CAM_ADMIN", "CLERK_ADMIN"].includes(u.role);

  document.getElementById("security-status-label").textContent =
    `Authenticated: ${u.name} [${u.role}] • Keys in Volatile Browser RAM Only`;
  document.getElementById("btn-lock-vault").classList.remove("hidden");

  // Association Switcher
  const sel = document.getElementById("assoc-select");
  sel.innerHTML = p.visibleAssociations
    .map((a) => {
      const ba = applyBrandingToAssoc(a);
      return `<option value="${esc(ba.id)}" ${ba.id === assoc.id ? "selected" : ""}>${esc(ba.name)} (${ba.unitCount} Units)</option>`;
    })
    .join("");

  document.getElementById("assoc-name").textContent = assoc.name;
  document.getElementById("assoc-subtitle").textContent = `${assoc.city} • ${assoc.county} • ${assoc.managementLabel}`;

  // Handle Zero-Knowledge Host Block screen when Clerk switches to $35/mo CAM Self-Admin CoA
  const zkPanel = document.getElementById("zk-blocked-panel");
  const kpiSec = document.getElementById("kpi-section");
  const recPanel = document.getElementById("records-panel");
  const audPanel = document.getElementById("audit-panel");
  const btnUpload = document.getElementById("btn-open-upload");
  const btnZip = document.getElementById("btn-turnover-zip");

  if (!dek) {
    zkPanel.classList.remove("hidden");
    document.getElementById("zk-doc-count").textContent = String(p.encryptedDocuments.length);
    kpiSec.classList.add("hidden");
    recPanel.classList.add("hidden");
    audPanel.classList.add("hidden");
    btnUpload.classList.add("hidden");
    btnZip.classList.add("hidden");
    return;
  }

  zkPanel.classList.add("hidden");
  kpiSec.classList.remove("hidden");
  recPanel.classList.remove("hidden");
  btnUpload.classList.toggle("hidden", !isAdmin);
  btnZip.classList.toggle("hidden", !isAdmin);

  // KPIs
  const catsCovered = new Set(runtime.decryptedDocs.map((d) => d.category));
  document.getElementById("kpi-coverage").textContent = `${catsCovered.size} / ${p.categories.length} Categories`;
  const onTime = runtime.decryptedDocs.filter((d) => d.compliance?.compliant).length;
  const pct = runtime.decryptedDocs.length ? Math.round((onTime / runtime.decryptedDocs.length) * 100) : 100;
  document.getElementById("kpi-timeliness").textContent = `${pct}% Compliant`;
  document.getElementById("kpi-user-role").textContent = `${u.role.replace("_", " ")}`;

  // Populate upload category dropdown
  document.getElementById("up-category").innerHTML = p.categories
    .map((c) => `<option value="${esc(c.code)}">${esc(c.label)} (${esc(c.statute)})</option>`)
    .join("");

  renderCategoriesGrid(p.categories);
  renderDocumentsRows(p.categories);
  renderAuditRows(isAdmin);
  updateStorageMath();
}

function renderCategoriesGrid(categories) {
  const counts = {};
  for (const d of runtime.decryptedDocs) counts[d.category] = (counts[d.category] || 0) + 1;

  const allCard = `
    <div class="cat-card ${runtime.selectedCategory === "ALL" ? "active" : ""}" data-cat="ALL">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
        <strong>All Official Records</strong>
        <span class="badge badge-slate">${runtime.decryptedDocs.length} Encrypted</span>
      </div>
      <div style="font-size:0.79rem; color:var(--muted);">View all 6 mandatory Florida § 718.111(12)(g) folders.</div>
    </div>`;

  const catCards = categories
    .map((c) => {
      const cnt = counts[c.code] || 0;
      return `
      <div class="cat-card ${runtime.selectedCategory === c.code ? "active" : ""}" data-cat="${esc(c.code)}">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
          <strong>${esc(c.label)}</strong>
          <span class="badge ${cnt > 0 ? "badge-green" : "badge-amber"}">${cnt > 0 ? `✓ ${cnt} Posted` : "Pending"}</span>
        </div>
        <div style="font-size:0.75rem; font-weight:700; color:var(--blue);">${esc(c.statute)} • ${esc(c.retention)}</div>
        <div style="font-size:0.78rem; color:var(--muted); margin-top:2px;">${esc(c.ruleSummary)}</div>
      </div>`;
    })
    .join("");

  const grid = document.getElementById("category-grid");
  grid.innerHTML = allCard + catCards;
  grid.querySelectorAll(".cat-card").forEach((card) => {
    card.addEventListener("click", () => {
      runtime.selectedCategory = card.getAttribute("data-cat") || "ALL";
      renderCategoriesGrid(categories);
      renderDocumentsRows(categories);
    });
  });
}

function renderDocumentsRows(categories) {
  const q = document.getElementById("search-input").value.trim().toLowerCase();
  const tierMode = document.getElementById("tier-filter").value;
  const catMap = Object.fromEntries(categories.map((c) => [c.code, c.label]));

  const rows = runtime.decryptedDocs.filter((d) => {
    if (runtime.selectedCategory !== "ALL" && d.category !== runtime.selectedCategory) return false;
    if (tierMode === "ACTIVE_ONLY" && d.archiveTier === "PERMANENT_ARCHIVE") return false;
    if (tierMode === "PERMANENT_ARCHIVE" && d.archiveTier !== "PERMANENT_ARCHIVE") return false;
    if (q && !`${d.title} ${d.filename} ${d.uploadedBy} ${d.plaintextSha256}`.toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });

  const tbody = document.getElementById("docs-tbody");
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding:24px; color:var(--muted);">No decrypted records match this filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows
    .map((d) => {
      const tierBadge =
        d.archiveTier === "PERMANENT_ARCHIVE"
          ? `<span class="badge badge-slate">Permanent Archive</span>`
          : `<span class="badge badge-green">Active 12-Mo / Core</span>`;
      const clockBadge = d.compliance?.compliant
        ? `<span class="badge badge-green">✓ ${esc(d.compliance.badge)}</span>`
        : `<span class="badge badge-amber">⚠ ${esc(d.compliance?.badge)}</span>`;
      const videoLink = d.videoUrl
        ? `<a class="btn btn-sm btn-outline" style="margin-top:5px;" href="${esc(d.videoUrl)}" target="_blank" rel="noopener">🎥 HB 913 Video</a>`
        : "";

      return `
      <tr>
        <td>
          <div style="font-weight:700; color:var(--navy);">${esc(d.title)}</div>
          <div style="font-size:0.79rem; color:var(--muted); margin-top:2px;">
            ${esc(catMap[d.category] || d.category)} • ${fmtBytes(d.plaintextSizeBytes)} • ${tierBadge}
          </div>
          <div style="font-size:0.76rem; color:var(--muted);">Published by ${esc(d.uploadedBy)}</div>
        </td>
        <td>
          <div><strong>Record:</strong> ${esc(d.recordCreatedDate)}</div>
          ${d.meetingDate ? `<div style="font-size:0.81rem; color:var(--blue);"><strong>Meeting:</strong> ${esc(d.meetingDate)}</div>` : ""}
          <div style="font-size:0.77rem; color:var(--muted);">Uploaded: ${esc(d.uploadedAt.slice(0, 10))}</div>
        </td>
        <td>${clockBadge}</td>
        <td>
          <div class="mono" title="Plaintext SHA-256: ${esc(d.plaintextSha256)}">PDF SHA-256: ${esc(d.plaintextSha256.slice(0, 14))}…</div>
          <div class="mono" style="color:var(--muted);" title="Ciphertext SHA-256: ${esc(d.ciphertextSha256)}">ENC SHA-256: ${esc(d.ciphertextSha256.slice(0, 14))}…</div>
        </td>
        <td>
          <div style="display:flex; flex-direction:column; gap:5px; align-items:flex-start;">
            <button class="btn btn-sm btn-blue" data-decrypt-id="${esc(d.id)}">🔓 Decrypt &amp; Open PDF</button>
            <button class="btn btn-sm btn-outline" data-cipher-id="${esc(d.id)}">🔬 Raw Ciphertext (.enc)</button>
            ${videoLink}
          </div>
        </td>
      </tr>`;
    })
    .join("");

  tbody.querySelectorAll("[data-decrypt-id]").forEach((btn) => {
    btn.addEventListener("click", () => handleDecryptAndOpen(btn.getAttribute("data-decrypt-id")));
  });
  tbody.querySelectorAll("[data-cipher-id]").forEach((btn) => {
    btn.addEventListener("click", () => handleInspectCiphertext(btn.getAttribute("data-cipher-id")));
  });
}

function renderAuditRows(isAdmin) {
  const panel = document.getElementById("audit-panel");
  panel.classList.toggle("hidden", !isAdmin);
  if (!isAdmin) return;
  document.getElementById("audit-list").innerHTML = runtime.decryptedAudits
    .slice(0, 10)
    .map(
      (l) => `
      <div style="padding:8px 0; border-bottom:1px solid #f1f5f9; display:flex; flex-wrap:wrap; justify-content:space-between; gap:8px;">
        <div><span class="badge badge-slate">${esc(l.action)}</span> <strong>${esc(l.actor)}</strong> — ${esc(l.detail)}</div>
        <div class="mono" style="color:var(--muted);">${esc(l.timestamp.replace("T", " ").slice(0, 19))} UTC</div>
      </div>`
    )
    .join("");
}

async function handleDecryptAndOpen(docId) {
  const doc = runtime.decryptedDocs.find((d) => d.id === docId);
  const dek = runtime.unwrappedDeks.get(runtime.selectedAssocId);
  if (!doc || !dek) return;

  const encBytes = await fetchRawCiphertextBytes(doc);
  const plainBytes = await aesGcmDecryptBytes(dek, encBytes);
  const verifiedHash = await sha256Hex(plainBytes);
  if (doc.plaintextSha256 && verifiedHash !== doc.plaintextSha256) {
    alert("Cryptographic integrity mismatch detected!");
    return;
  }
  const pdfBlob = new Blob([plainBytes], { type: "application/pdf" });
  const blobUrl = URL.createObjectURL(pdfBlob);
  window.open(blobUrl, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
}

async function handleInspectCiphertext(docId) {
  const doc = runtime.decryptedDocs.find((d) => d.id === docId);
  if (!doc) return;
  const encBytes = await fetchRawCiphertextBytes(doc);
  const ivHex = bytesToHex(encBytes.slice(0, 12));
  const sampleBytes = encBytes.slice(12, 204);
  const hexLines = [];
  for (let i = 0; i < sampleBytes.length; i += 16) {
    const slice = sampleBytes.slice(i, i + 16);
    const hexPart = Array.from(slice, (b) => b.toString(16).padStart(2, "0")).join(" ");
    const asciiPart = Array.from(slice, (b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : ".")).join("");
    hexLines.push(`${i.toString(16).padStart(4, "0")}  ${hexPart.padEnd(48, " ")}  |${asciiPart}|`);
  }
  const hasPdfHeader = new TextDecoder("latin1").decode(encBytes).includes("%PDF");

  document.getElementById("cipher-meta").innerHTML =
    `<strong>Storage Path:</strong> <code>${esc(doc.encryptedPath)}</code> (${fmtBytes(encBytes.length)})<br/>` +
    `<strong>96-Bit AES-GCM IV:</strong> <code>${ivHex}</code> • <strong>Contains "%PDF" Plaintext?</strong> <span class="badge badge-green">${hasPdfHeader ? "YES (FAIL)" : "NO — 100% OPAQUE CIPHERTEXT"}</span>`;
  document.getElementById("cipher-dump").textContent = hexLines.join("\n");
  document.getElementById("cipher-modal").classList.remove("hidden");
}

async function handleClientTurnoverZip() {
  const dek = runtime.unwrappedDeks.get(runtime.selectedAssocId);
  const assoc = applyBrandingToAssoc(runtime.vaultPayload?.selectedAssociation);
  if (!dek || !assoc) return;

  const entries = [];
  for (const doc of runtime.decryptedDocs) {
    const encBytes = await fetchRawCiphertextBytes(doc);
    const plainBytes = await aesGcmDecryptBytes(dek, encBytes);
    entries.push({
      name: `${doc.category}/${doc.filename}`,
      data: plainBytes,
    });
  }
  entries.push({
    name: "HB913_20_DAY_TURNOVER_MANIFEST.json",
    data: JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        exportedBy: runtime.currentUser.name,
        statutoryAuthority: "Florida Statute § 718.111(12)(g) & HB 913 (20-Business-Day CAM Record Turnover)",
        association: assoc.name,
        unitCount: assoc.unitCount,
        totalRecords: runtime.decryptedDocs.length,
        records: runtime.decryptedDocs.map((d) => ({
          id: d.id,
          category: d.category,
          title: d.title,
          filename: d.filename,
          plaintextSha256: d.plaintextSha256,
          uploadedAt: d.uploadedAt,
        })),
      },
      null,
      2
    ),
  });

  const zipBlob = buildClientZip(entries);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(zipBlob);
  a.download = `${assoc.id}_HB913_Official_Records_Turnover.zip`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

function buildMinimalSamplePdfBytes(textLine) {
  const stream = `BT /F1 12 Tf 48 720 Td (${textLine.replace(/[()\\]/g, "")}) Tj ET`;
  const raw = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
    `4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    "trailer << /Root 1 0 R >>",
    "%%EOF",
  ].join("\n");
  return new TextEncoder().encode(raw);
}

function lockVaultAndWipeRam() {
  runtime.sessionToken = null;
  runtime.currentUser = null;
  runtime.unwrappedDeks.clear();
  runtime.vaultPayload = null;
  runtime.decryptedDocs = [];
  runtime.decryptedAudits = [];
  document.getElementById("login-password").value = "";
  document.getElementById("vault-screen").classList.add("hidden");
  document.getElementById("auth-screen").classList.remove("hidden");
  document.getElementById("btn-lock-vault").classList.add("hidden");
  document.getElementById("security-status-label").textContent =
    "Vault Locked — RAM Keys Wiped • Zero Unauthenticated Visibility";
}

// ============================================================================
// WIRE EVENTS & BOOT
// ============================================================================
document.querySelectorAll("[data-fill-email]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById("login-email").value = btn.getAttribute("data-fill-email");
    document.getElementById("login-password").value = btn.getAttribute("data-fill-pass");
    document.getElementById("auth-error").classList.add("hidden");
  });
});

document.getElementById("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errBox = document.getElementById("auth-error");
  const submitBtn = document.getElementById("btn-login-submit");
  errBox.classList.add("hidden");
  submitBtn.disabled = true;
  submitBtn.textContent = "⏳ Deriving 256-Bit PBKDF2 Key (210,000 rounds)...";

  try {
    await authenticateAccount(
      document.getElementById("login-email").value,
      document.getElementById("login-password").value
    );
    await loadVaultForSelectedAssoc();
    document.getElementById("auth-screen").classList.add("hidden");
    document.getElementById("vault-screen").classList.remove("hidden");
    renderVaultDashboard();
  } catch (err) {
    errBox.textContent = err.message || "Authentication failed.";
    errBox.classList.remove("hidden");
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "🔑 Derive Key & Unlock Encrypted Vault";
  }
});

document.getElementById("btn-lock-vault").addEventListener("click", lockVaultAndWipeRam);

document.getElementById("assoc-select").addEventListener("change", async (e) => {
  runtime.selectedAssocId = e.target.value;
  await loadVaultForSelectedAssoc();
  renderVaultDashboard();
});

document.getElementById("search-input").addEventListener("input", () => {
  if (runtime.vaultPayload) renderDocumentsRows(runtime.vaultPayload.categories);
});
document.getElementById("tier-filter").addEventListener("change", () => {
  if (runtime.vaultPayload) renderDocumentsRows(runtime.vaultPayload.categories);
});

document.getElementById("btn-toggle-pitch").addEventListener("click", () => {
  document.getElementById("pitch-panel").classList.toggle("hidden");
});
document.getElementById("btn-close-pitch").addEventListener("click", () => {
  document.getElementById("pitch-panel").classList.add("hidden");
});
document.getElementById("calc-meetings").addEventListener("input", updateStorageMath);
document.getElementById("calc-years").addEventListener("input", updateStorageMath);
document.getElementById("btn-turnover-zip").addEventListener("click", handleClientTurnoverZip);

// White-label branding modal
document.getElementById("btn-open-branding").addEventListener("click", () => {
  const b = getBranding();
  document.getElementById("br-pm").value = b.pmFirm;
  document.getElementById("br-coa1").value = b.coa1Name;
  document.getElementById("br-units1").value = b.coa1Units;
  document.getElementById("br-coa2").value = b.coa2Name;
  document.getElementById("br-units2").value = b.coa2Units;
  document.getElementById("branding-modal").classList.remove("hidden");
});
document.getElementById("btn-close-branding").addEventListener("click", () => {
  document.getElementById("branding-modal").classList.add("hidden");
});
document.getElementById("btn-reset-branding").addEventListener("click", () => {
  localStorage.removeItem(BRAND_STORAGE_KEY);
  document.getElementById("branding-modal").classList.add("hidden");
  renderBrandStrings();
});
document.getElementById("branding-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const next = {
    pmFirm: document.getElementById("br-pm").value.trim() || DEFAULT_BRANDING.pmFirm,
    coa1Name: document.getElementById("br-coa1").value.trim() || DEFAULT_BRANDING.coa1Name,
    coa1Units: Number(document.getElementById("br-units1").value) || 48,
    coa2Name: document.getElementById("br-coa2").value.trim() || DEFAULT_BRANDING.coa2Name,
    coa2Units: Number(document.getElementById("br-units2").value) || 84,
  };
  localStorage.setItem(BRAND_STORAGE_KEY, JSON.stringify(next));
  document.getElementById("branding-modal").classList.add("hidden");
  renderBrandStrings();
});

// Upload & Client-Side Encryption Modal
document.getElementById("btn-open-upload").addEventListener("click", () => {
  document.getElementById("up-created").value = new Date().toISOString().slice(0, 10);
  document.getElementById("upload-feedback").classList.add("hidden");
  document.getElementById("demo-file-note").textContent = "";
  runtime.syntheticPlainBytes = null;
  runtime.syntheticFilename = null;
  document.getElementById("upload-modal").classList.remove("hidden");
});
document.getElementById("btn-close-upload").addEventListener("click", () => {
  document.getElementById("upload-modal").classList.add("hidden");
});
document.getElementById("btn-cancel-upload").addEventListener("click", () => {
  document.getElementById("upload-modal").classList.add("hidden");
});

document.getElementById("btn-demo-clean").addEventListener("click", () => {
  document.getElementById("up-category").value = "MEETING_MINUTES";
  document.getElementById("up-title").value = "December 2026 Approved Board Meeting Minutes";
  document.getElementById("up-meeting").value = new Date().toISOString().slice(0, 10);
  document.getElementById("up-video").value = "https://youtu.be/example-board-recording";
  document.getElementById("up-attest").checked = true;
  runtime.syntheticPlainBytes = buildMinimalSamplePdfBytes(
    "APPROVED BOARD MINUTES - Motion carried unanimously to adopt 2027 preventive roof maintenance schedule."
  );
  runtime.syntheticFilename = "Dec_2026_Approved_Minutes.pdf";
  document.getElementById("up-file").value = "";
  document.getElementById("demo-file-note").textContent = "Loaded sample PDF: Dec_2026_Approved_Minutes.pdf";
  document.getElementById("upload-feedback").classList.add("hidden");
});

document.getElementById("btn-demo-ssn").addEventListener("click", () => {
  document.getElementById("up-category").value = "BUDGETS_FINANCIALS";
  document.getElementById("up-title").value = "Unredacted Owner Delinquency & SSN Report";
  document.getElementById("up-attest").checked = true;
  runtime.syntheticPlainBytes = buildMinimalSamplePdfBytes(
    "RESTRICTED LEDGER - Unit 108 Owner SSN 123-45-6789 - Unit Delinquency Aging $4,180"
  );
  runtime.syntheticFilename = "Unredacted_SSN_Ledger.pdf";
  document.getElementById("up-file").value = "";
  document.getElementById("demo-file-note").textContent = "Loaded unredacted test PDF: Unredacted_SSN_Ledger.pdf";
  document.getElementById("upload-feedback").classList.add("hidden");
});

document.getElementById("upload-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fb = document.getElementById("upload-feedback");
  const dek = runtime.unwrappedDeks.get(runtime.selectedAssocId);
  if (!dek) return;

  let plainBytes = runtime.syntheticPlainBytes;
  let filename = runtime.syntheticFilename;
  const fileInput = document.getElementById("up-file");
  if (fileInput.files && fileInput.files[0]) {
    filename = fileInput.files[0].name;
    plainBytes = new Uint8Array(await fileInput.files[0].arrayBuffer());
  }
  if (!plainBytes) {
    fb.className = "alert-box alert-red";
    fb.textContent = "Select a PDF file or click 'Load Clean Minutes PDF' above.";
    fb.classList.remove("hidden");
    return;
  }

  const title = document.getElementById("up-title").value.trim();

  // 1. Pre-encryption § 718.111(12)(c) PII/SSN scan inside browser RAM!
  const piiIssues = scanPlaintextForPii(title, plainBytes);
  if (piiIssues.length > 0) {
    fb.className = "alert-box alert-red";
    fb.textContent = `Blocked in Browser Before Upload (§ 718.111(12)(c) Guardrail): ${piiIssues.join(" ")}`;
    fb.classList.remove("hidden");
    return;
  }

  // 2. Encrypt PDF bytes + metadata + audit entry with AES-256-GCM in browser RAM!
  const plaintextSha256 = await sha256Hex(plainBytes);
  const encFileBytes = await aesGcmEncryptBytes(dek, plainBytes);
  const encMetaBytes = await aesGcmEncryptBytes(
    dek,
    new TextEncoder().encode(
      JSON.stringify({
        title,
        filename: filename.replace(/[^a-zA-Z0-9._-]/g, "_"),
        uploadedBy: runtime.currentUser.name,
        videoUrl: document.getElementById("up-video").value.trim() || null,
      })
    )
  );
  const encAuditBytes = await aesGcmEncryptBytes(
    dek,
    new TextEncoder().encode(
      JSON.stringify({
        actor: runtime.currentUser.name,
        detail: `Client-encrypted & published '${title}' (${plainBytes.length.toLocaleString()} B) • SHA-256 ${plaintextSha256.slice(0, 16)}...`,
      })
    )
  );

  if (!runtime.isStaticMode) {
    const res = await fetch("./api/documents", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${runtime.sessionToken}`,
      },
      body: JSON.stringify({
        assocId: runtime.selectedAssocId,
        category: document.getElementById("up-category").value,
        encryptedFileBase64: bytesToB64(encFileBytes),
        encryptedMetaBase64: bytesToB64(encMetaBytes),
        encryptedAuditBase64: bytesToB64(encAuditBytes),
        plaintextSizeBytes: plainBytes.length,
        plaintextSha256,
        recordCreatedDate: document.getElementById("up-created").value,
        meetingDate: document.getElementById("up-meeting").value || null,
        noticeRule: document.getElementById("up-rule").value,
        archiveTier: document.getElementById("up-tier").value,
        piiAttested: document.getElementById("up-attest").checked,
      }),
    });
    const out = await res.json();
    if (!res.ok) {
      fb.className = "alert-box alert-red";
      fb.textContent = out.error || "Upload failed.";
      fb.classList.remove("hidden");
      return;
    }
  } else {
    const docId = `doc-live-${Date.now()}`;
    runtime.staticMemoryBlobs.set(docId, encFileBytes);
    runtime.staticDb.documents.push({
      id: docId,
      assocId: runtime.selectedAssocId,
      category: document.getElementById("up-category").value,
      encryptedPath: `${runtime.selectedAssocId}/${docId}.enc`,
      encryptedMetaBase64: bytesToB64(encMetaBytes),
      plaintextSizeBytes: plainBytes.length,
      encryptedSizeBytes: encFileBytes.length,
      plaintextSha256,
      ciphertextSha256: await sha256Hex(encFileBytes),
      recordCreatedDate: document.getElementById("up-created").value,
      uploadedAt: new Date().toISOString(),
      meetingDate: document.getElementById("up-meeting").value || null,
      noticeRule: document.getElementById("up-rule").value,
      archiveTier: document.getElementById("up-tier").value,
      piiAttested: true,
    });
    runtime.staticDb.auditLog.push({
      id: `aud-live-${Date.now()}`,
      assocId: runtime.selectedAssocId,
      timestamp: new Date().toISOString(),
      action: "ENCRYPTED_RECORD_PUBLISHED",
      encryptedDetailBase64: bytesToB64(encAuditBytes),
    });
  }

  document.getElementById("upload-modal").classList.add("hidden");
  document.getElementById("upload-form").reset();
  await loadVaultForSelectedAssoc();
  renderVaultDashboard();
});

document.getElementById("btn-close-cipher").addEventListener("click", () => {
  document.getElementById("cipher-modal").classList.add("hidden");
});

(async () => {
  renderBrandStrings();
  await initTransport();
})();
