const statusEl = document.getElementById("status");
const jupiterBtn = document.getElementById("jupiter-btn");
const phantomBtn = document.getElementById("phantom-btn");
const solflareBtn = document.getElementById("solflare-btn");
const wcBtn = document.getElementById("wc-btn");
const signPanel = document.getElementById("sign-panel");
const connectPanel = document.getElementById("connect-panel");
const signSummaryEl = document.getElementById("sign-summary");
const signBtn = document.getElementById("sign-btn");
const accountPicker = document.getElementById("account-picker");
const accountList = document.getElementById("account-list");

const urlParams = new URLSearchParams(window.location.search);
const signMode = urlParams.get("mode") === "sign";
const signRequestId = urlParams.get("requestId") || "";
const preferredWallet = urlParams.get("expectedWallet") || "";

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function isVersionedTx(txBytes) {
  return txBytes.length > 0 && (txBytes[0] & 0x80) !== 0;
}

async function ensureInjectedProvider(provider) {
  if (!provider.publicKey && provider.connect) {
    await provider.connect();
  }
  return provider;
}

async function getInjectedActiveWallet(walletName = "jupiter") {
  const injected = getInjectedProvider(walletName);
  if (!injected) {
    return "";
  }
  try {
    const provider = await ensureInjectedProvider(injected.provider);
    return getProviderPubkey(provider);
  } catch {
    return "";
  }
}

async function syncDashboardToActiveWallet(expectedWallet, walletName) {
  const activeWallet = await getInjectedActiveWallet(walletName || "jupiter");
  if (!activeWallet || !expectedWallet || accountsMatch(activeWallet, expectedWallet)) {
    return null;
  }
  const injected = getInjectedProvider(walletName || "jupiter");
  const label = injected?.label || "Jupiter Wallet";
  await reportSession(activeWallet, label, "injected");
  return activeWallet;
}

function setStatus(message, kind = "") {
  statusEl.textContent = message;
  statusEl.className = kind;
}

function isFetchFailure(err) {
  const message = String(err?.message || err || "").trim();
  return message === "Failed to fetch" || message === "NetworkError when attempting to fetch resource.";
}

async function fetchLocal(url, options = {}) {
  try {
    return await fetch(url, options);
  } catch (err) {
    if (isFetchFailure(err)) {
      throw new Error(
        "Cannot reach the CLMM Dashboard sign server on this tab.\n\n" +
          "Close this browser tab. In the desktop app click Create Orca Band again — " +
          "a fresh tab will open. Do not reuse an old sign tab.",
      );
    }
    throw err;
  }
}

async function importLocal(moduleUrl, label) {
  try {
    return await import(moduleUrl);
  } catch (err) {
    if (isFetchFailure(err)) {
      throw new Error(
        `Could not load ${label} from the local dashboard bridge.\n\n` +
          "Rebuild CLMM-Dashboard.exe or restart the app, then try Create Orca Band again.",
      );
    }
    throw err;
  }
}

async function reportSession(pubkey, walletName, connectionType) {
  const response = await fetchLocal("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      pubkey,
      wallet_name: walletName,
      connection_type: connectionType,
    }),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || `Session save failed (${response.status})`);
  }
  setStatus(
    `Connected ${walletName}\n${pubkey}\n\nReturn to CLMM Dashboard — wallet field will update.`,
    "ok",
  );
}

function getProviderPubkey(provider) {
  if (!provider?.publicKey) {
    return "";
  }
  return String(
    provider.publicKey.toString?.() ||
      provider.publicKey.toBase58?.() ||
      provider.publicKey,
  ).trim();
}

function accountsMatch(left, right) {
  return Boolean(left && right && left.trim() === right.trim());
}

function shortAddress(address) {
  const value = String(address || "").trim();
  if (value.length <= 12) {
    return value;
  }
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function walletMismatchError(expectedWallet, activeWallet, walletLabel) {
  return (
    `Wrong account active in ${walletLabel}.\n\n` +
    `Dashboard expects: ${expectedWallet}\n` +
    `Browser wallet:    ${activeWallet || "(not connected)"}\n\n` +
    `Open your ${walletLabel} extension, switch to ${shortAddress(expectedWallet)}, ` +
    "then click Sign Transaction again."
  );
}

function getInjectedProvider(walletName = "") {
  const preferred = String(walletName || "").toLowerCase();
  const providers = [
    {
      label: "Jupiter Wallet",
      match: () => preferred.includes("jupiter"),
      get: () => window.jupiter?.solana || window.JupiterWallet || window.jupiterWallet,
    },
    {
      label: "Phantom",
      match: () => preferred.includes("phantom"),
      get: () => window.solana || window.phantom?.solana,
    },
    {
      label: "Solflare",
      match: () => preferred.includes("solflare"),
      get: () => window.solflare,
    },
    {
      label: "Jupiter Wallet",
      match: () => true,
      get: () => window.jupiter?.solana || window.JupiterWallet || window.jupiterWallet,
    },
    {
      label: "Phantom",
      match: () => true,
      get: () => window.solana || window.phantom?.solana,
    },
    {
      label: "Solflare",
      match: () => true,
      get: () => window.solflare,
    },
  ];

  for (const entry of providers) {
    if (!entry.match()) {
      continue;
    }
    const provider = entry.get();
    if (provider?.signTransaction) {
      return { provider, label: entry.label };
    }
  }
  return null;
}

function getWalletAccountAddress(account) {
  return String(account?.address || account?.publicKey?.toString?.() || "").trim();
}

function collectWalletAccounts(wallet, connectedAccounts = []) {
  const entries = [];
  const seen = new Set();
  for (const account of [...connectedAccounts, ...(wallet?.accounts || [])]) {
    const address = getWalletAccountAddress(account);
    if (!address || seen.has(address)) {
      continue;
    }
    seen.add(address);
    entries.push({ account, address });
  }
  return entries;
}

function findWalletAccount(wallet, expectedWallet, connectedAccounts = []) {
  const accounts = collectWalletAccounts(wallet, connectedAccounts);
  if (expectedWallet) {
    const match = accounts.find((entry) => accountsMatch(entry.address, expectedWallet));
    if (match) {
      return match.account;
    }
  }
  return accounts[0]?.account || null;
}

function formatAccountChoices(entries) {
  return entries
    .map((entry, index) => `  Account ${index + 1}: ${entry.address}`)
    .join("\n");
}

async function promptAccountSelection(accountEntries, walletName) {
  const sortedEntries = [...accountEntries];
  if (preferredWallet) {
    sortedEntries.sort((left, right) => {
      const leftMatch = accountsMatch(left.address, preferredWallet) ? -1 : 0;
      const rightMatch = accountsMatch(right.address, preferredWallet) ? -1 : 0;
      return leftMatch - rightMatch;
    });
  }

  const activeWallet = await getInjectedActiveWallet("jupiter");

  if (!accountPicker || !accountList) {
    const fallback =
      sortedEntries.find((entry) => activeWallet && accountsMatch(entry.address, activeWallet)) ||
      sortedEntries.find((entry) => accountsMatch(entry.address, preferredWallet)) ||
      sortedEntries[0];
    if (!fallback) {
      throw new Error("No wallet accounts returned.");
    }
    await reportSession(fallback.address, walletName, "wallet-standard");
    return fallback;
  }

  if (connectPanel) {
    connectPanel.style.display = "none";
  }
  accountPicker.style.display = "block";
  accountList.innerHTML = "";
  setStatus(
    preferredWallet
      ? `Select the linked account to use. Dashboard currently expects ${preferredWallet}.`
      : "Select which linked Jupiter account to use.",
  );

  return new Promise((resolve, reject) => {
    sortedEntries.forEach((entry, index) => {
      const button = document.createElement("button");
      button.type = "button";
      const isActive = activeWallet && accountsMatch(entry.address, activeWallet);
      const isPreferred = preferredWallet && accountsMatch(entry.address, preferredWallet);
      button.className = isActive || isPreferred ? "" : "secondary";
      const suffix = isActive
        ? " (active in Jupiter)"
        : isPreferred
          ? " (dashboard wallet)"
          : "";
      button.textContent = `Account ${index + 1}: ${entry.address}${suffix}`;
      button.addEventListener("click", async () => {
        try {
          button.disabled = true;
          await reportSession(entry.address, walletName, "wallet-standard");
          accountPicker.style.display = "none";
          resolve(entry);
        } catch (err) {
          button.disabled = false;
          reject(err);
        }
      });
      accountList.appendChild(button);
    });
  });
}

async function getPreferredWalletStandard(walletName = "") {
  const { getWallets } = await importLocal("/vendor/wallet-standard-app.js", "wallet-standard");
  const api = getWallets();
  const wallets = typeof api.get === "function" ? api.get() : [];
  const preferred = String(walletName || "").toLowerCase();
  return (
    wallets.find((w) => preferred && w.name.toLowerCase().includes(preferred)) ||
    wallets.find((w) => w.name.toLowerCase().includes("jupiter")) ||
    wallets[0] ||
    null
  );
}

async function ensureWalletStandardConnected(wallet) {
  const { StandardConnect } = await importLocal(
    "/vendor/wallet-standard-features.js",
    "wallet-standard features",
  );
  if (!(StandardConnect in wallet.features)) {
    return [];
  }
  try {
    const { accounts } = await wallet.features[StandardConnect].connect({ silent: true });
    return accounts || [];
  } catch {
    const { accounts } = await wallet.features[StandardConnect].connect();
    return accounts || [];
  }
}

async function getWalletStandardSigner(expectedWallet, walletName) {
  const wallet = await getPreferredWalletStandard(walletName);
  if (!wallet || !("solana:signTransaction" in wallet.features)) {
    return null;
  }

  const connectedAccounts = await ensureWalletStandardConnected(wallet);
  const accountEntries = collectWalletAccounts(wallet, connectedAccounts);
  if (!accountEntries.length) {
    return null;
  }

  const matched = expectedWallet
    ? accountEntries.find((entry) => accountsMatch(entry.address, expectedWallet))
    : accountEntries[0];
  if (!matched) {
    throw new Error(
      `${wallet.name} does not include ${expectedWallet}.\n\nLinked accounts:\n${formatAccountChoices(
        accountEntries,
      )}\n\nClick Disconnect in the dashboard, Connect again, and choose Account 2.`,
    );
  }

  return {
    type: "wallet-standard",
    wallet,
    account: matched.account,
    label: wallet.name,
    activeWallet: matched.address,
    accountEntries,
  };
}

function extractSignedBytes(value) {
  if (!value) {
    return null;
  }
  if (value instanceof Uint8Array) {
    return value.length ? value : null;
  }
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return bytes.length ? bytes : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const bytes = extractSignedBytes(item);
      if (bytes?.length) {
        return bytes;
      }
    }
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    try {
      const bytes = base64ToBytes(trimmed);
      return bytes.length ? bytes : null;
    } catch {
      return null;
    }
  }
  if (typeof value.serialize === "function") {
    try {
      const serialized = value.serialize();
      return extractSignedBytes(serialized);
    } catch {
      try {
        const serialized = value.serialize({
          requireAllSignatures: false,
          verifySignatures: false,
        });
        return extractSignedBytes(serialized);
      } catch {
        return null;
      }
    }
  }
  if (value.signedTransaction) {
    return extractSignedBytes(value.signedTransaction);
  }
  if (value.transaction) {
    return extractSignedBytes(value.transaction);
  }
  if (value.signature) {
    return extractSignedBytes(value.signature);
  }
  return null;
}

function signatureIsPopulated(signature) {
  if (!signature) {
    return false;
  }
  const bytes =
    signature instanceof Uint8Array ? signature : new Uint8Array(signature);
  return bytes.length === 64 && bytes.some((byte) => byte !== 0);
}

function resolveSignedBytes(txBytes, signed, versioned, walletAddress, libs) {
  const direct = extractSignedBytes(signed);
  if (direct?.length) {
    return direct;
  }

  const { VersionedTransaction, Transaction, PublicKey } = libs;

  if (signed && typeof signed === "object") {
    try {
      if (versioned && signed.signatures?.length) {
        const tx = VersionedTransaction.deserialize(txBytes);
        const signerKeys = tx.message.staticAccountKeys || [];
        signed.signatures.forEach((signature, index) => {
          if (!signatureIsPopulated(signature)) {
            return;
          }
          const signerKey = signerKeys[index] || new PublicKey(walletAddress);
          tx.addSignature(signerKey, signature);
        });
        const merged = tx.serialize();
        if (merged?.length) {
          return merged;
        }
      }

      if (!versioned && signed.signatures?.length) {
        const tx = Transaction.from(txBytes);
        signed.signatures.forEach((signature, index) => {
          if (!signatureIsPopulated(signature)) {
            return;
          }
          const pubkey = tx.feePayer || new PublicKey(walletAddress);
          tx.addSignature(pubkey, signature);
        });
        const merged = tx.serialize({
          requireAllSignatures: false,
          verifySignatures: false,
        });
        if (merged?.length) {
          return merged;
        }
      }
    } catch {
      // fall through to signature-only merge
    }

    for (const candidate of [signed.signature, signed.signatures?.[0]]) {
      const sigBytes = extractSignedBytes(candidate);
      if (sigBytes?.length !== 64 || !walletAddress) {
        continue;
      }
      try {
        if (versioned) {
          const tx = VersionedTransaction.deserialize(txBytes);
          tx.addSignature(new PublicKey(walletAddress), sigBytes);
          return tx.serialize();
        }
        const tx = Transaction.from(txBytes);
        tx.addSignature(new PublicKey(walletAddress), sigBytes);
        return tx.serialize({ requireAllSignatures: false, verifySignatures: false });
      } catch {
        // try next candidate
      }
    }
  }

  return null;
}

async function signBytesWithWallet({
  txBytes,
  versioned,
  expectedWallet,
  walletName,
  signer,
  Transaction,
  VersionedTransaction,
  PublicKey,
}) {
  const libs = { VersionedTransaction, Transaction, PublicKey };
  const attempts = [];

  let walletStandardSigner = null;
  if (signer.type === "wallet-standard") {
    walletStandardSigner = signer;
  } else {
    try {
      walletStandardSigner = await getWalletStandardSigner(expectedWallet, walletName);
    } catch {
      walletStandardSigner = null;
    }
  }

  if (walletStandardSigner?.wallet?.features?.["solana:signTransaction"]) {
    try {
      const result = await walletStandardSigner.wallet.features[
        "solana:signTransaction"
      ].signTransaction({
        account: walletStandardSigner.account,
        transaction: txBytes,
        chain: "solana:mainnet",
      });
      const bytes = resolveSignedBytes(
        txBytes,
        result,
        versioned,
        expectedWallet,
        libs,
      );
      if (bytes?.length) {
        return bytes;
      }
      attempts.push("wallet-standard returned no signed bytes");
    } catch (err) {
      attempts.push(`wallet-standard: ${String(err.message || err)}`);
    }
  }

  if (signer.type === "injected") {
    const tx = versioned
      ? VersionedTransaction.deserialize(txBytes)
      : Transaction.from(txBytes);

    try {
      const signed = await signer.provider.signTransaction(tx);
      const bytes = resolveSignedBytes(
        txBytes,
        signed,
        versioned,
        expectedWallet,
        libs,
      );
      if (bytes?.length) {
        return bytes;
      }
      attempts.push("injected signTransaction returned no signed bytes");
    } catch (err) {
      attempts.push(`injected signTransaction: ${String(err.message || err)}`);
    }

    if (typeof signer.provider.signAllTransactions === "function") {
      try {
        const unsigned = versioned
          ? VersionedTransaction.deserialize(txBytes)
          : Transaction.from(txBytes);
        const signedList = await signer.provider.signAllTransactions([unsigned]);
        const bytes = resolveSignedBytes(
          txBytes,
          signedList,
          versioned,
          expectedWallet,
          libs,
        );
        if (bytes?.length) {
          return bytes;
        }
        attempts.push("injected signAllTransactions returned no signed bytes");
      } catch (err) {
        attempts.push(`injected signAllTransactions: ${String(err.message || err)}`);
      }
    }
  }

  throw new Error(
    "Wallet returned an empty signed transaction.\n\n" +
      "In Jupiter: approve the full transaction (not just connect), then try again.\n\n" +
      (attempts.length ? `Details:\n${attempts.join("\n")}` : ""),
  );
}

async function connectInjected(getProvider, label) {
  const provider = getProvider();
  if (!provider) {
    throw new Error(
      `${label} extension not detected in this browser. Install it or use WalletConnect.`,
    );
  }
  setStatus(`Opening ${label} approve dialog...`);
  const result = await provider.connect();
  const pubkey = result?.publicKey?.toString?.() || provider.publicKey?.toString?.();
  if (!pubkey) {
    throw new Error(`${label} did not return a public key.`);
  }
  await reportSession(pubkey, label, "injected");
  return provider;
}

async function connectWalletStandard(preferredNames) {
  const wallet = await getPreferredWalletStandard(preferredNames[0] || "jupiter");
  if (!wallet) {
    throw new Error(
      "No browser wallets detected. Install Jupiter Wallet or Phantom in Chrome, then reload this page.",
    );
  }

  const { StandardConnect } = await importLocal(
    "/vendor/wallet-standard-features.js",
    "wallet-standard features",
  );
  if (!(StandardConnect in wallet.features)) {
    throw new Error(`${wallet.name} does not support connect on this page.`);
  }

  setStatus(`Opening ${wallet.name} approve dialog...`);
  const { accounts } = await wallet.features[StandardConnect].connect();
  const accountEntries = collectWalletAccounts(wallet, accounts);
  if (!accountEntries.length) {
    throw new Error(`${wallet.name} did not return any accounts.`);
  }

  if (accountEntries.length > 1) {
    const activeWallet = await getInjectedActiveWallet("jupiter");
    const activeEntry = activeWallet
      ? accountEntries.find((entry) => accountsMatch(entry.address, activeWallet))
      : null;
    if (activeEntry) {
      await reportSession(activeEntry.address, wallet.name, "injected");
      setStatus(
        `Connected Jupiter active account\n${activeEntry.address}\n\nReturn to CLMM Dashboard — wallet field will update.`,
        "ok",
      );
      return wallet;
    }
    await promptAccountSelection(accountEntries, wallet.name);
    return wallet;
  }

  await reportSession(accountEntries[0].address, wallet.name, "wallet-standard");
  return wallet;
}

function staleTransactionError(expectedWallet, activeWallet) {
  return (
    `Transaction was built for:\n${expectedWallet}\n\n` +
    `Jupiter active account is:\n${activeWallet}\n\n` +
    "The dashboard wallet was updated to your active Jupiter account.\n" +
    "Return to CLMM Dashboard → Refresh Orca Data → Create Orca Band again."
  );
}

async function getSigningWallet(expectedWallet, walletName) {
  const injected = getInjectedProvider(walletName);
  if (injected) {
    const provider = await ensureInjectedProvider(injected.provider);
    const activeWallet = getProviderPubkey(provider);
    if (!activeWallet) {
      throw new Error(`${injected.label} did not expose an active account. Open the extension and try again.`);
    }
    if (expectedWallet && !accountsMatch(activeWallet, expectedWallet)) {
      await reportSession(activeWallet, injected.label, "injected");
      throw new Error(staleTransactionError(expectedWallet, activeWallet));
    }
    return {
      type: "injected",
      provider,
      label: injected.label,
      activeWallet,
    };
  }

  try {
    const walletStandard = await getWalletStandardSigner(expectedWallet, walletName);
    if (walletStandard) {
      return walletStandard;
    }
  } catch (err) {
    const message = String(err?.message || err);
    if (message.includes("does not include") || message.includes("Linked accounts")) {
      throw err;
    }
  }

  throw new Error(
    `No signing wallet found for ${shortAddress(expectedWallet)}. ` +
      "Open Jupiter Wallet in Chrome with your active account, then try again.",
  );
}

async function signPendingTransaction() {
  if (!signRequestId) {
    throw new Error("Missing sign request id.");
  }

  const pendingResp = await fetchLocal(
    `/api/pending-sign?requestId=${encodeURIComponent(signRequestId)}`,
  );
  if (!pendingResp.ok) {
    const err = await pendingResp.json().catch(() => ({}));
    throw new Error(err.error || "No pending transaction to sign.");
  }
  const pending = await pendingResp.json();
  const expectedWallet = String(pending.expected_wallet || "").trim();
  const walletName = String(pending.wallet_name || "").trim();

  setStatus("Loading wallet signer...");
  const signer = await getSigningWallet(expectedWallet, walletName);

  const { Transaction, VersionedTransaction, PublicKey } = await importLocal(
    "/vendor/solana-web3.js",
    "Solana web3.js",
  );
  const txBytes = base64ToBytes(pending.unsigned_tx_base64);
  const versioned = isVersionedTx(txBytes);

  setStatus("Approve the transaction in your wallet...");
  const signedBytes = await signBytesWithWallet({
    txBytes,
    versioned,
    expectedWallet,
    walletName,
    signer,
    Transaction,
    VersionedTransaction,
    PublicKey,
  });
  const signedB64 = bytesToBase64(signedBytes);

  const saveResp = await fetchLocal("/api/signed-tx", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      request_id: signRequestId,
      signed_tx_base64: signedB64,
    }),
  });
  if (!saveResp.ok) {
    const err = await saveResp.json().catch(() => ({}));
    throw new Error(err.error || "Failed to return signed transaction to dashboard.");
  }

  setStatus(
    "Transaction signed.\n\nReturn to CLMM Dashboard — it will broadcast automatically.",
    "ok",
  );
}

function initSignMode() {
  if (connectPanel) connectPanel.style.display = "none";
  if (signPanel) signPanel.style.display = "block";
  document.title = "CLMM Dashboard — Sign Transaction";
  const port = window.location.port || "80";
  setStatus(`Sign server ready on port ${port}. Click Sign Transaction when ready.`);

  fetchLocal(`/api/pending-sign?requestId=${encodeURIComponent(signRequestId)}`)
    .then((r) => r.json())
    .then((data) => {
      const lines = [];
      if (data.expected_wallet) {
        lines.push(`Sign with wallet: ${data.expected_wallet}`);
      }
      if (data.wallet_name) {
        lines.push(`Wallet app: ${data.wallet_name}`);
      }
      if (data.summary) {
        lines.push("", data.summary);
      }
      if (signSummaryEl && lines.length) {
        signSummaryEl.textContent = lines.join("\n");
      }
      void (async () => {
        const activeWallet = await getInjectedActiveWallet(data.wallet_name || "jupiter");
        if (
          data.expected_wallet &&
          activeWallet &&
          !accountsMatch(data.expected_wallet, activeWallet)
        ) {
          await syncDashboardToActiveWallet(data.expected_wallet, data.wallet_name);
          if (signBtn) {
            signBtn.disabled = true;
          }
          setStatus(staleTransactionError(data.expected_wallet, activeWallet), "err");
          return;
        }
        const walletHint = data.expected_wallet
          ? `Signing with Jupiter active account:\n${data.expected_wallet}`
          : "Review the transaction, then click Sign Transaction.";
        setStatus(walletHint);
      })();
    })
    .catch((err) => setStatus(String(err.message || err), "err"));

  if (signBtn) {
    signBtn.addEventListener("click", async () => {
      try {
        await signPendingTransaction();
      } catch (err) {
        setStatus(String(err.message || err), "err");
      }
    });
  }
}

if (signMode) {
  initSignMode();
} else {
  jupiterBtn.addEventListener("click", async () => {
    try {
      await connectInjected(
        () => window.jupiter?.solana || window.JupiterWallet || window.jupiterWallet,
        "Jupiter Wallet",
      );
    } catch (err) {
      try {
        await connectWalletStandard(["jupiter"]);
      } catch (fallbackErr) {
        setStatus(
          `${String(err.message || err)}\n\nFallback: ${String(fallbackErr.message || fallbackErr)}`,
          "err",
        );
      }
    }
  });

  phantomBtn.addEventListener("click", async () => {
    try {
      await connectInjected(() => window.solana || window.phantom?.solana, "Phantom");
    } catch (err) {
      setStatus(String(err.message || err), "err");
    }
  });

  solflareBtn.addEventListener("click", async () => {
    try {
      await connectInjected(() => window.solflare, "Solflare");
    } catch (err) {
      setStatus(String(err.message || err), "err");
    }
  });

  let appKitModal = null;

  async function ensureWalletConnect() {
    const projectId = window.CLMM_PROJECT_ID;
    if (!projectId || projectId.includes("PROJECT_ID")) {
      throw new Error(
        "WalletConnect needs a Reown Project ID (free at dashboard.reown.com → paste in Settings). " +
          "Jupiter Wallet and Phantom work without it.",
      );
    }

    if (appKitModal) {
      return appKitModal;
    }

    setStatus("Loading WalletConnect...");
    const { createAppKit } = await import("https://esm.sh/@reown/appkit@1.7.16");
    const { SolanaAdapter } = await import("https://esm.sh/@reown/appkit-adapter-solana@1.7.16");
    const { solana } = await import("https://esm.sh/@reown/appkit/networks@1.7.16");

    const adapter = new SolanaAdapter();
    appKitModal = createAppKit({
      adapters: [adapter],
      networks: [solana],
      projectId,
      metadata: {
        name: "CLMM Band Manager",
        description: "Orca CLMM band monitoring and balancing",
        url: window.location.origin,
        icons: ["https://avatars.githubusercontent.com/u/179229932"],
      },
      features: { analytics: false },
    });

    appKitModal.subscribeAccount((account) => {
      if (account?.isConnected && account.address) {
        reportSession(account.address, "WalletConnect", "walletconnect").catch((err) => {
          setStatus(String(err.message || err), "err");
        });
      }
    });

    return appKitModal;
  }

  wcBtn.addEventListener("click", async () => {
    try {
      const modal = await ensureWalletConnect();
      setStatus("Scan the WalletConnect QR with Phantom mobile, Solflare, etc.");
      await modal.open();
    } catch (err) {
      setStatus(String(err.message || err), "err");
    }
  });

  fetchLocal("/api/status")
    .then((r) => r.json())
    .then((data) => {
      if (data.connected && data.pubkey) {
        setStatus(`Already connected: ${data.wallet_name}\n${data.pubkey}`, "ok");
      }
    })
    .catch(() => {});
}