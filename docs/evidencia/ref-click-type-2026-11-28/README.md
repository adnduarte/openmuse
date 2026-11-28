# Evidencia — click/type por ref con el centro del bounding-box

**Fecha:** 2026-11-28.
**Repo:** `adnduarte/openmuse` (fork de `CopilotKit/openmuse`), servicio `apps/worker`.
**Rama:** `fix/ref-click-type-2026-11-28`, apilada sobre
`feat/worker-snapshot-2026-11-12` (PR #1 abierto; ya incluye el merge del PR #3).
**Commit de código:** `ce452a7`.
**PR:** https://github.com/adnduarte/openmuse/pull/4 (base
`feat/worker-snapshot-2026-11-12`, no `main`).

## Hallazgo: ¿el snapshot expone coordenadas?

**No.** El árbol de accesibilidad de CDP que consume el worker no trae geometría
y el contrato del snapshot publica solo refs opacos:

- `apps/worker/src/snapshot.ts:12-20` — `SnapshotAxNode` acepta
  `role`, `name`, `value`, `properties` y `backendDOMNodeId` (uso interno),
  pero no bounding-box.
- `apps/worker/src/snapshot.ts:22-30` — `SnapshotElement` publica
  `ref`, `role`, `name`, `value`, `type`, `disabled`, `checked`; sin
  coordenadas.
- Contrato del harness (`juxa-harness` `src/core/agent-computer/snapshot-dom.ts`)
  también usa `ref`/`rol`/`nombre`, sin bounds. No se tocó ese repo.

La geometría se resuelve **en tiempo de acción**: se localiza el elemento por
`[data-juxa-ref]`, se mide su bounding-box y se clickea el centro. Así el
snapshot no crece ni se vuelve obsoleto por scroll.

## Implementación

| Archivo:línea | Qué hace |
|---|---|
| `apps/worker/src/ref-geometry.ts:40` | `centroBoundingBox`: centro determinista y validación de viewport (puro, sin Chromium). |
| `apps/worker/src/browser.ts:153` | `resolverCentroRef`: scroll al elemento, `boundingBox`, compensación del borde para `locator.click({position})` y hit-test del centro. |
| `apps/worker/src/browser.ts:257` | `click` por ref: pointer click real en el centro del bounding-box. |
| `apps/worker/src/browser.ts:268-293` | `text` por ref: valida editable/disabled/readOnly, enfoca con click real en el centro, selecciona el contenido previo y escribe con `keyboard.insertText`. |
| `apps/worker/src/browser.ts:466` | `framenavigated` invalida los refs de la página anterior, incluso si la navegación ocurre después de responder. |
| `apps/worker/src/snapshot-refs.ts:83` | `resolverObjetivoRef` (ref + selector); `resolverSelectorRef` se conserva retrocompatible. |

Contrato: se mantiene `POST /sessions/:id/input` con
`{type: click|text|key|scroll}` y el click legacy `{x,y}`. Se añade el par
`ref`/`snapshotId` que el harness ya envía. No se agregó endpoint nuevo.
El HITL sigue en el harness; el worker solo recibe llamadas ya aprobadas y
autenticadas con bearer token.

## Resultados

| Archivo | Comando | Resultado |
|---|---|---|
| `01-typecheck.txt` | `npm --prefix apps/worker run typecheck` | exit 0 |
| `02-unit-tests.txt` | `npm --prefix apps/worker run test:snapshot` | 21/21 PASS |
| `03-lifecycle.txt` | `PLAYWRIGHT_BROWSERS_PATH=/Users/adnduarte/juxa-pw-browsers node --experimental-strip-types --test apps/worker/tests/lifecycle.test.ts` | 5/5 PASS |

Evidencia de click real tomada de `03-lifecycle.txt`:

```text
ℹ click by ref: {"trusted":true,"x":48,"y":781,"centerX":48.609375,"centerY":781.9375,"ref":"ec7b8434fef2d8259"}
ℹ type by ref: {"trusted":true,"value":"after@example.test"}
```

- `trusted:true` demuestra que el evento lo generó el navegador (no
  `element.click()` ni asignación de `value`).
- `x`/`y` del evento quedan a menos de 1 px del centro del rect del elemento.
- El botón del fixture está 1600 px debajo del fold: el worker lo scrollea
  antes de medir y clickear.

Casos cubiertos por el lifecycle:

1. Click por ref en botón fuera del viewport → scroll + click en el centro real.
2. Type por ref en input prellenado → reemplazo con teclado real.
3. Type por ref en un botón → `REF_NOT_ACTIONABLE` sin tocar la página.
4. Click por ref cubierto por un overlay → `REF_NOT_ACTIONABLE` sin click.
5. `ref`/`snapshotId` inválidos, vencidos o ajenos → `INVALID_INPUT`,
   `SNAPSHOT_STALE`, `REF_NOT_FOUND`.
6. Click por ref que navega → el snapshot anterior queda `SNAPSHOT_STALE`.

## Límites y riesgos

- **Apilado:** depende de `feat/worker-snapshot-2026-11-12` (PR #1 abierto);
  no se puede integrar a `main` antes que H4.
- **El adaptador del harness sigue devolviendo 501** para `click`/`type` con
  `ref` hasta que un PR del harness reenvíe `ref`/`snapshotId`. Este carril es
  el lado worker.
- **Solo frame superior:** los elementos dentro de iframes se omiten del
  snapshot y el hit-test usa `document.elementFromPoint` del frame principal.
- **Overlay / pointer-events:** si el centro no llega al elemento, falla
  cerrado (`REF_NOT_ACTIONABLE`); no busca otro punto del elemento.
- **`text` por ref** se limita a `input` text-like, `textarea` y
  `contenteditable`; `select`, `date`, `file` y checkboxes no se manejan con
  `text`.
- **Snapshot en memoria:** reiniciar el worker invalida refs; el cliente debe
  pedir un snapshot nuevo.
- **Sin deploy ni merge.** No se tocó `main` ni el checkout compartido.

## Checkout intacto

- `/Users/adnduarte/openmuse` sigue en `main` (`a4944f4`), sin cambios.
- Todo el trabajo vive en el worktree aislado `/private/tmp/openmuse-refclick`.
