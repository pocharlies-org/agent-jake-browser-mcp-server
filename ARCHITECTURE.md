# ARCHITECTURE.md — agent-jake-browser-mcp-server

> Servidor MCP de Browser Harness (canónico: `pocharlies-org/agent-jake-browser-mcp-server`, tronco `master`).
> Escrito por `developer` en INFRA-386 (primer commit de M1B); el `architect` lo revisa y es quien lo mantiene.

## 1. Clientes y versiones

| cliente | repositorio | versión / contrato | cómo llega |
|---|---|---|---|
| Servidor MCP (HTTP + stdio) | este repo (`packages/core`) | `docs/contracts/browser-harness-v3.md` (negociado), `-v2.md` y `-v1.md` (**deprecated**, v1 = legacy) | imagen construida desde este repo |
| Extensión de Chrome | `pocharlies-org/agent-jake-browser-mcp-extension` | misma `PROTOCOL_VERSION`; recibe `@agent-jake-browser/protocol` como tgz vendorizado | manual / zip de `/download` |
| Imagen k8s | `pocharlies-org/k8s-agentjake-browser-mcp-pocharlies` (tronco `main`) | pin por digest en `k8s/base/manifest.yaml` | ArgoCD `agentjake-browser-mcp` |
| Casas | `packages/house-pocharlies`, `packages/house-staticduo` | adaptadores; dependen de core | composición en `entrypoints/` |

## 2. Dependencias, en ambos sentidos

- **Depende de** — `ws`, `@modelcontextprotocol/sdk` 1.30.x, `zod`, `express`, `@aws-sdk/client-s3` (fuente S3 de `/download`, INFRA-1727).
- **Dependen de él** — la extensión (wire WS), el AgentGateway (#149, `mcp.browser.tools`), el updater diario
  (`ci/update-watch.yaml` de dgx-infra, entradas `agent-browser-server`/`-extension`, DGX-147/309; hoy apunta a
  los forks `jibanez-staticduo/*`, no a este repo) y la imagen del repo k8s.
- Dirección de imports: `house-*` → `core` → `protocol`. **`core` y `protocol` nunca importan una casa**
  (CI: grep `house-pocharlies|house-staticduo|op-safe` = 0 sobre `packages/core` y `packages/protocol`).

## 3. Stack

Node 22/24, TypeScript, npm workspaces, vitest, tsup, zod 4.

## 4. Componentes compartidos

| concepto | pieza canónica | ruta |
|---|---|---|
| Esquemas de mensajes, errores, negociación de versión, límites, catálogo de tools | `@agent-jake-browser/protocol` | `packages/protocol` (**único sitio**; la extensión lo recibe vendorizado) |
| Registro de conexiones y binding por sesión | `ConnectionRegistry`, `SessionBroker` | `packages/core/src/` |
| Tokens / pairing | `token-store.ts`, `pairing-store.ts`; reglas del token en `checkHandshake` (`ws-server.ts`): llega por `Sec-WebSocket-Protocol` (`ajb` + `ajb.token.<base64url>`, solo se responde `ajb`; `?token=` se rechaza diciendo que hay que actualizar la extensión), atado a su `connectionId`, alta y administración solo por loopback | `packages/core/src/` |

Prohibida una segunda copia de esquemas (JSON/TS a mano).

## 5. Cómo se construye aquí

Funciones que la imagen de producción ya usaba (INFRA-721): `connection-target.ts` (nombres de conexión
`AGENT_BROWSER_CONNECTION_LABELS`, conexión por defecto `AGENT_BROWSER_DEFAULT_CONNECTION`, elección por sesión MCP; **solo
endpoint legacy**), `browser_fill_secret` (lee `AGENT_BROWSER_OP_BIN read <op://ref>` en el servidor y teclea con
`browser_type` + `secret`; el envoltorio `op` del despliegue elige el backend de 1Password y no vive aquí), `browser_passkey`
(capability `passkey` en el negociado) y `GET /download/latest.json` (`published-extension.ts`, `BROWSER_EXTENSION_DIR`). Los
esquemas de argumentos de las dos tools nuevas están en `packages/protocol/src/tool-args.ts`. Nada de esto nombra una casa.

**El navegador de Dani nunca es destino implícito (JAKE-9):** las conexiones de `AGENT_BROWSER_EXPLICIT_ONLY_CONNECTIONS`
(por defecto `mac` y su id) solo las mueve la llamada que las nombra: no entran en el default de sesión, el configurado, la
única conectada ni la última usada (y con default configurado ningún navegador se elige por ser el único), y nombrarlas no queda pegajoso. En `/ws/harness` (no activo en producción) el binding
es persistente, así que allí ni se auto-atan ni se pueden elegir. `stdio` queda fuera. Evita accidentes; no es control de
acceso: el servidor no sabe quién llama.

**De dónde sale lo servido por `/download` (INFRA-1727):** con `BROWSER_EXTENSION_S3_BUCKET` definido (producción), las tres
rutas de descarga (`/download`, `/download/artifact.zip`, `/download/latest.json`) leen el bucket OVH del job de publicación
de `agent-jake-browser-mcp-extension` (`extension/latest.json` + `extension/builds/<build>/…zip`, claves inmutables; `latest.json`
se cachea ~60 s y el zip por build). Si el S3 falla —incluido el 403 de una clave ausente, que OVH no distingue de una denegada—
la respuesta es **503**: nunca el zip embebido de la imagen. Sin la variable (dev/tests) la lectura por `BROWSER_EXTENSION_DIR`
queda intacta. La inyección de `config.json` (`patchedExtensionZip`) se hace sobre el buffer descargado. Credenciales: `AWS_*`
del ExternalSecret del subusuario de solo lectura sobre `extension/*` (repo k8s).

Endpoint legacy (sin versión, parser intacto) y endpoint **negociado** `/ws/harness` aparte; nunca se cae de uno
al otro por timeout. `maxPayload` de 32 MiB (33 554 432 B) solo en el negociado. El binding de navegador es por
sesión MCP; el core no elige por «último usado» en el endpoint negociado. En el legacy, la pestaña (y la ventana)
por sesión y `browser_claim_tab` los resuelve el core (`session-tabs.ts`, `tab-reaper.ts`); en el negociado son de
INFRA-413 (extensión), que consume `sessionId`/`tabHandle` de la petición.

### Iniciar sesión en Google (JAKE-11, validado 2026-12-27)

No hace falta código nuevo: basta `browser_fill_secret` en la conexión con IP residencial (`casa`), nunca en una con IP
de datacenter. Qué ítem de 1Password toca cada cuenta no vive aquí: skill `browser-login` y ticket.

1. `browser_new_tab` en `https://accounts.google.com/AddSession` (sirve para la primera cuenta y para añadir otra;
   las sesiones anteriores siguen abiertas) y comprueba antes en `/SignOutOptions` si la cuenta ya está dentro. Si
   sale el selector de cuentas, pulsa «Use another account» / «Usar otra cuenta»: sin eso no existe `#identifierId`.
2. Correo con `browser_type` en `#identifierId`; contraseña con `browser_fill_secret` en `input[name="Passwd"]`. Si
   sale la pantalla de passkey: «Try another way» → «Enter your password».
3. Segundo paso: «Google Authenticator» → `browser_fill_secret` en `#totpPin` con
   `op://<vault>/<item>/<campo TOTP>?attribute=otp`.
4. Si la cuenta no ofrece Authenticator (solo «Sí» en el teléfono, llave o recuperación), **se para**: no se dispara el
   aviso al móvil ni la recuperación de cuenta. Falta dar de alta un TOTP en esa cuenta y guardarlo en 1Password.

Ojo: `item_get` del MCP de 1Password devuelve en claro los campos TOTP y las notas; no sirve para mirar un ítem de
login (INFRA-2205).

## 6. Tests

`npm test` (incluye build), `npm run test:contract` (wire legacy + negociado + matriz de versiones + capas),
`npm run typecheck`. Los tests legacy no se editan; los del wire negociado van al lado.

Contrato de versión (INFRA-390): **una sola matriz**, `packages/core/tests/fixtures/harness/version-matrix.json`, idéntica
byte a byte a `vendor/protocol/version-matrix.json` de la extensión (`cases` = vista servidor, `extensionView` = vista
extensión, `artifactView` = el tgz vendorizado frente al pack de este código). `packages/protocol/tools/compare.mjs`
compara por contenido el tgz vendorizado con el pack de `packages/protocol` (lo que `verify.mjs` no ve: un tgz
alterado pero coherente consigo mismo). `layering.test.ts` también fija que `packages/protocol` es el único sitio de
esquemas: los que `core` aún tiene (hasta M1B.3) están listados y ninguno crece ni aparece uno nuevo.

## 7. CI/CD

`.github/workflows/ci.yml` en runners **`arc-k8s`** (regla ci-runners-arc). Sin despliegue desde este repo.
El job `contract` ejecuta `test:contract` y, con la extensión (`vendor/protocol`) en checkout, la igualdad de la matriz y
`compare.mjs`. La extensión es la rama del mismo nombre si existe (PRs apareadas) o `master`: un cambio de protocolo
sube a ambos repos con el mismo nombre de rama, y la extensión se re-vendoriza desde un commit del servidor.

## 8. Trampas

- Forks (`jibanez-staticduo/*`) ≠ canónico (`pocharlies-org/*`): el updater aún apunta a los forks.
- El puerto `18766` es el local **propuesto** para el negociado, no una regla de descubrimiento.
- El entero de wire `1` del hello no es la «v1» del doc de contrato legacy.
- Si DGX-309 sigue en el host x86, la meta es el clúster.
