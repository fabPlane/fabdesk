# Localizing Fabdesk

The desktop and browser clients share React components and catalogs in
[`packages/ui/src/i18n`](../packages/ui/src/i18n). Mobile has its own UI.

## Add or change a message

1. Pick a key for the meaning and context, such as `home.running`. Use separate
   keys for a save confirmation and a project's save date, even if the English
   words overlap.
2. Add the complete message in `en.ts` and every other language catalog. Each
   catalog implements `Record<Message, string>`. Include placeholders with the
   same names and multiplicities in every translation. Translators can move
   them to fit the sentence.
3. Call `const { t } = useLanguage()` in the component. Translate labels,
   empty states, hints, tooltips, search terms and accessible names together.
   Keep command aliases in English alongside the translated search text.
   Keep user content, paths, identifiers and API values intact.
4. Let the system format regional dates. Use the UI locale with
   `Intl.RelativeTimeFormat` for words like “yesterday”. Use a replacement
   callback for dynamic text so dollar signs remain literal.

For example, the English message `"{count} running"` can become
`"{count} 件実行中"` in Japanese.

```tsx
const { t, locale } = useLanguage();
return <span>{t("home.running").replace("{count}", () => active.toLocaleString(locale))}</span>;
```

For formatted messages, see [WorkEventText](../packages/ui/src/work/WorkEventText.tsx).
It splits the translated template once, then inserts React nodes for the actor
and title. This preserves emphasis, escapes user text and lets each language
choose where the verb goes. Never interpret a translation as HTML.

## Add a language

1. Add its native name to `languages` in `locales.ts`. Check the HTML language
   tag, regional variants and script handling. Automatic detection tries the
   preferred languages in order, then English. The existing Chinese catalog
   uses Simplified Chinese, so Traditional Chinese tags skip it.
2. Add a catalog following the structure in `ja.ts`, import it in `catalogs.ts`
   and register it in `catalogs` in picker order. Update any tests that assert
   the old picker size. Add detection tests for the new language.
3. Test Settings → Appearance → Language. Preview a choice, reset it, save it
   and reload. Check a second browser tab. Only the saved preference belongs
   in `fabdesk.language`. Desktop refreshes OS preferences on focus and
   language changes. A manual choice stays active until Automatic is selected.

## Verify a change

From the repository root, run `bun run --filter '@fabdesk/ui' test` and
`bun run --filter '@fabdesk/ui' typecheck`. Inspect the UI at narrow widths
with long names and both empty and populated lists. Ask a native speaker
to check wording, especially activity verbs, counts and permission prompts.
A successful placeholder test cannot establish translation quality.

## Remaining translation work

- Check the detailed Routers, Voice and Remote access panels, agent model
  options, shortcut descriptions and the remaining privacy explanations.
- Review tool-specific workspace tabs, board commands, diagnostics returned
  by the core and help text that still appears in English.
- Review the Work feed in each language with real examples of commits,
  issues, reviews and pull requests. Include a missing account, long titles,
  and one or several additional open pull requests.
