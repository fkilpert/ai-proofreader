/**
 * Determine whether a URL points to a local loopback endpoint
 * (localhost, 127.0.0.0/8, ::1, *.localhost).
 */
export function isLocalhostUrl(urlString) {
  if (typeof urlString !== "string" || !urlString.trim()) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(urlString.trim());
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host === "[::1]" || host === "0.0.0.0") {
    return true;
  }
  if (host.endsWith(".localhost")) {
    return true;
  }
  // IPv4 loopback 127.0.0.0/8
  if (/^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(host)) {
    return true;
  }
  return false;
}

/**
 * Extract a display-friendly host (hostname + optional port) from a URL.
 */
export function getDisplayHost(urlString) {
  if (typeof urlString !== "string" || !urlString.trim()) {
    return "(unconfigured)";
  }
  try {
    const parsed = new URL(urlString.trim());
    return parsed.host || parsed.hostname || urlString;
  } catch {
    return urlString.trim();
  }
}

/**
 * Inspect Thunderbird ComposeDetails to determine whether the draft is marked
 * for OpenPGP or S/MIME encryption.
 */
export function getEncryptionInfo(composeDetails) {
  if (!composeDetails || typeof composeDetails !== "object") {
    return { isEncrypted: false, technology: null, encryptBody: false, encryptSubject: false };
  }

  const tech = composeDetails.selectedEncryptionTechnology;
  if (tech && typeof tech === "object") {
    const encryptBody = Boolean(tech.encryptBody);
    const encryptSubject = Boolean(tech.encryptSubject);
    const isEncrypted = encryptBody || encryptSubject;
    const techName = typeof tech.name === "string" && tech.name
      ? tech.name
      : (typeof tech.type === "string" && tech.type ? tech.type : "OpenPGP/S/MIME");
    return {
      isEncrypted,
      technology: isEncrypted ? techName : null,
      encryptBody,
      encryptSubject,
    };
  }

  // Defensive fallback for older/alternate shape
  if (composeDetails.isEncrypted) {
    return {
      isEncrypted: true,
      technology: "OpenPGP/S/MIME",
      encryptBody: true,
      encryptSubject: Boolean(composeDetails.encryptSubject),
    };
  }

  return { isEncrypted: false, technology: null, encryptBody: false, encryptSubject: false };
}

/**
 * Determine what pre-flight privacy/length confirmations are required before
 * sending email text to the configured LLM.
 */
export function evaluatePreflightGuards({ settings, composeDetails, totalCharCount }) {
  const isLocal = isLocalhostUrl(settings?.apiBaseUrl);
  const host = getDisplayHost(settings?.apiBaseUrl);
  const encryption = getEncryptionInfo(composeDetails);

  const encryptedExternalWarning = Boolean(
    !isLocal && settings?.warnEncryptedExternal && encryption.isEncrypted,
  );
  const externalConfirmationNeeded = Boolean(!isLocal && settings?.confirmExternalApi);
  const lengthWarningNeeded = Boolean(
    settings?.maxCharWarningThreshold && totalCharCount > settings.maxCharWarningThreshold,
  );

  return {
    isLocal,
    host,
    encryption,
    encryptedExternalWarning,
    externalConfirmationNeeded,
    lengthWarningNeeded,
    needsUserConfirmation: encryptedExternalWarning || externalConfirmationNeeded || lengthWarningNeeded,
  };
}

/**
 * Whether an earlier confirmation in this compose window covers a new request, so
 * Retry can send at once. It covers the request when it goes to the same host and
 * every warning the new request would show was already shown when the user confirmed.
 */
export function canReuseConsent(consent, guards) {
  if (!guards?.needsUserConfirmation) return true;
  if (!consent || typeof consent !== "object") return false;
  if (consent.host !== guards.host) return false;
  if (guards.encryptedExternalWarning && !consent.encryptedWarningShown) return false;
  if (guards.lengthWarningNeeded && !consent.lengthWarningShown) return false;
  return true;
}

/** The consent record stored when the user confirms a request with these guards. */
export function consentFromGuards(guards, now = Date.now()) {
  return {
    host: guards?.host || "",
    encryptedWarningShown: Boolean(guards?.encryptedExternalWarning),
    lengthWarningShown: Boolean(guards?.lengthWarningNeeded),
    grantedAt: now,
  };
}
