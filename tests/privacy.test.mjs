import test from "node:test";
import assert from "node:assert/strict";

import {
  isLocalhostUrl,
  getDisplayHost,
  getEncryptionInfo,
  evaluatePreflightGuards,
  canReuseConsent,
  consentFromGuards,
} from "../extension/lib/privacy.js";

test("isLocalhostUrl identifies loopback endpoints accurately", () => {
  assert.equal(isLocalhostUrl("http://localhost:11434/v1"), true);
  assert.equal(isLocalhostUrl("http://127.0.0.1:1234/v1"), true);
  assert.equal(isLocalhostUrl("http://127.0.1.5:8000/v1"), true);
  assert.equal(isLocalhostUrl("http://[::1]:11434/v1"), true);
  assert.equal(isLocalhostUrl("http://ollama.localhost/v1"), true);

  assert.equal(isLocalhostUrl("https://api.openai.com/v1"), false);
  assert.equal(isLocalhostUrl("https://openrouter.ai/api/v1"), false);
  assert.equal(isLocalhostUrl("http://192.168.1.50:11434/v1"), false);
  assert.equal(isLocalhostUrl("not-a-url"), false);
  assert.equal(isLocalhostUrl(""), false);
});

test("getDisplayHost formats host safely", () => {
  assert.equal(getDisplayHost("https://api.openai.com/v1"), "api.openai.com");
  assert.equal(getDisplayHost("http://localhost:11434/v1"), "localhost:11434");
  assert.equal(getDisplayHost(""), "(unconfigured)");
});

test("getEncryptionInfo detects OpenPGP and S/MIME encryption", () => {
  assert.deepEqual(getEncryptionInfo({}), {
    isEncrypted: false,
    technology: null,
    encryptBody: false,
    encryptSubject: false,
  });

  const pgp = getEncryptionInfo({
    selectedEncryptionTechnology: {
      name: "OpenPGP",
      encryptBody: true,
      encryptSubject: true,
    },
  });
  assert.equal(pgp.isEncrypted, true);
  assert.equal(pgp.technology, "OpenPGP");
  assert.equal(pgp.encryptBody, true);
  assert.equal(pgp.encryptSubject, true);

  const signedOnly = getEncryptionInfo({
    selectedEncryptionTechnology: {
      name: "OpenPGP",
      encryptBody: false,
      encryptSubject: false,
    },
  });
  assert.equal(signedOnly.isEncrypted, false);
});

test("evaluatePreflightGuards combines external, encryption, and length checks", () => {
  const localGuards = evaluatePreflightGuards({
    settings: {
      apiBaseUrl: "http://localhost:11434/v1",
      confirmExternalApi: true,
      warnEncryptedExternal: true,
      maxCharWarningThreshold: 1000,
    },
    composeDetails: {
      selectedEncryptionTechnology: { name: "OpenPGP", encryptBody: true },
    },
    totalCharCount: 200,
  });
  assert.equal(localGuards.isLocal, true);
  assert.equal(localGuards.needsUserConfirmation, false);

  const externalEncrypted = evaluatePreflightGuards({
    settings: {
      apiBaseUrl: "https://api.openai.com/v1",
      confirmExternalApi: false,
      warnEncryptedExternal: true,
      maxCharWarningThreshold: 1000,
    },
    composeDetails: {
      selectedEncryptionTechnology: { name: "S/MIME", encryptBody: true },
    },
    totalCharCount: 200,
  });
  assert.equal(externalEncrypted.isLocal, false);
  assert.equal(externalEncrypted.encryptedExternalWarning, true);
  assert.equal(externalEncrypted.needsUserConfirmation, true);

  const lengthOnly = evaluatePreflightGuards({
    settings: {
      apiBaseUrl: "http://localhost:11434/v1",
      confirmExternalApi: true,
      warnEncryptedExternal: true,
      maxCharWarningThreshold: 100,
    },
    composeDetails: {},
    totalCharCount: 250,
  });
  assert.equal(lengthOnly.lengthWarningNeeded, true);
  assert.equal(lengthOnly.needsUserConfirmation, true);
});

test("Retry reuses the consent for the same host and the warnings already shown", () => {
  const confirmedGuards = {
    host: "chat-ai.academiccloud.de",
    needsUserConfirmation: true,
    encryptedExternalWarning: false,
    lengthWarningNeeded: false,
  };
  const consent = consentFromGuards(confirmedGuards, 1000);
  assert.deepEqual(consent, {
    host: "chat-ai.academiccloud.de",
    encryptedWarningShown: false,
    lengthWarningShown: false,
    grantedAt: 1000,
  });

  assert.equal(canReuseConsent(consent, confirmedGuards), true);
  assert.equal(canReuseConsent(null, confirmedGuards), false, "no consent yet");
  assert.equal(canReuseConsent(consent, { ...confirmedGuards, host: "api.openai.com" }), false, "other host");
  assert.equal(
    canReuseConsent(consent, { ...confirmedGuards, lengthWarningNeeded: true }),
    false,
    "the draft grew past the length warning since",
  );
  assert.equal(
    canReuseConsent(consent, { ...confirmedGuards, encryptedExternalWarning: true }),
    false,
    "the draft is now marked for encryption",
  );
  assert.equal(
    canReuseConsent(consentFromGuards({ ...confirmedGuards, lengthWarningNeeded: true }), {
      ...confirmedGuards,
      lengthWarningNeeded: true,
    }),
    true,
    "the length warning was shown when the user confirmed",
  );
  assert.equal(canReuseConsent(null, { needsUserConfirmation: false }), true, "nothing to confirm");
});
