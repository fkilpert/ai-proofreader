/**
 * The English name of a language code such as "de" or "en-GB" ("German",
 * "English (United Kingdom)"): models follow a name more reliably than a code.
 * Falls back to the code itself.
 */
export function languageName(code) {
  const tag = typeof code === "string" && code.trim() ? code.trim() : "en";
  try {
    const name = new Intl.DisplayNames(["en"], { type: "language", languageDisplay: "standard" }).of(tag);
    return name && name !== tag ? `${name} (${tag})` : tag;
  } catch {
    return tag;
  }
}

/**
 * Build OpenAI chat-completion messages for proofreading an email.
 */
export function buildProofreadMessages({
  subject = "",
  body = "",
  isSelectionOnly = false,
  settings = {},
  uiLanguage = "en",
}) {
  const includeStyle = Boolean(settings.includeStyleSuggestions);
  const allowedCategories = includeStyle
    ? `"spelling", "grammar", or "style"`
    : `"spelling" or "grammar"`;

  const emailLangRule = !settings.emailLanguage || settings.emailLanguage === "auto"
    ? "Automatically detect the language(s) of the email. Support mixed/multilingual emails without flagging valid words or phrases in another language."
    : `Treat the target email language/dialect as: ${settings.emailLanguage}.`;

  let explanationLangRule;
  if (!settings.explanationLanguage || settings.explanationLanguage === "match_email") {
    explanationLangRule = "Write each issue's `reason` in the same language as the email text where the issue appears.";
  } else if (settings.explanationLanguage === "ui") {
    explanationLangRule = `Write each issue's \`reason\` in ${languageName(uiLanguage)}, whatever the language of the email.`;
  } else {
    explanationLangRule = `Write each issue's \`reason\` in: ${settings.explanationLanguage}.`;
  }

  const ignoreList = Array.isArray(settings.personalIgnoreList)
    ? settings.personalIgnoreList.filter((t) => typeof t === "string" && t.trim())
    : [];

  const ignoreRule = ignoreList.length > 0
    ? `\n- NEVER flag these user-ignored terms/phrases: ${ignoreList.map((t) => JSON.stringify(t)).join(", ")}.`
    : "";

  const customRule = typeof settings.customInstructions === "string" && settings.customInstructions.trim()
    ? `\n- Additional user instructions: ${settings.customInstructions.trim()}`
    : "";

  const scopeRule = includeStyle
    ? "- Flag spelling errors, grammar/punctuation errors, and genuine style/clarity improvements (category `style`). Keep style suggestions concise and practical."
    : "- Flag ONLY objective spelling, grammar, and clear punctuation errors. Do NOT suggest stylistic rewrites, tone changes, or phrasing preferences.";

  const systemPrompt = [
    "You are an expert email proofreader. Analyze the provided email text and return ONLY a valid JSON object with no extra prose.",
    "",
    "Rules:",
    scopeRule,
    `- ${emailLangRule}`,
    `- ${explanationLangRule}`,
    "- Every `original` field MUST be an exact, verbatim substring copied character-for-character from the input (preserving exact casing and punctuation). Keep `original` as short and targeted as possible (the erroneous word or minimal phrase).",
    "- Never output an issue where `replacement` equals `original`.",
    "- Include short verbatim `contextBefore` (up to 25 characters immediately preceding `original`) and `contextAfter` (up to 25 characters immediately following `original`) to disambiguate repeated words.",
    "- Preserve names, email addresses, URLs, code snippets, and intentional formatting unless clearly misspelled.",
    "- If there are no issues, return empty arrays.",
    ignoreRule,
    customRule,
    "",
    "Required JSON output schema:",
    "{",
    '  "subjectIssues": [',
    "    {",
    '      "original": "exact substring from subject",',
    '      "replacement": "corrected substring",',
    `      "category": ${allowedCategories},`,
    '      "reason": "Brief 1-sentence explanation.",',
    '      "contextBefore": "up to 25 chars before",',
    '      "contextAfter": "up to 25 chars after"',
    "    }",
    "  ],",
    '  "bodyIssues": [',
    "    {",
    '      "original": "exact substring from body",',
    '      "replacement": "corrected substring",',
    `      "category": ${allowedCategories},`,
    '      "reason": "Brief 1-sentence explanation.",',
    '      "contextBefore": "up to 25 chars before",',
    '      "contextAfter": "up to 25 chars after"',
    "    }",
    "  ]",
    "}",
  ]
    .filter((line) => line !== "")
    .join("\n");

  const checkSubject = !isSelectionOnly && typeof subject === "string" && subject.trim().length > 0;

  const userParts = [];
  if (checkSubject) {
    userParts.push("Proofread both the Subject and Body below.");
    userParts.push("=== SUBJECT ===");
    userParts.push(subject);
    userParts.push("=== BODY ===");
    userParts.push(body);
  } else {
    userParts.push(
      isSelectionOnly
        ? "Proofread ONLY the selected email excerpt below. Return an empty array for `subjectIssues`."
        : "Proofread the email body below. Return an empty array for `subjectIssues`.",
    );
    userParts.push("=== BODY ===");
    userParts.push(body);
  }

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: userParts.join("\n") },
  ];
}
