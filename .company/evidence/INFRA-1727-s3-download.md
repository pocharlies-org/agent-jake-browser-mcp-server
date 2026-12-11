# Evidencia · INFRA-1727 pieza 2 (servidor lee de S3)

Rama `INFRA-1727-s3-download` sobre `origin/master` (8f64ba1). Ejecutado en el worktree
`/home/dibanez/orca/workspaces/agent-jake-browser-mcp-server/INFRA-1727-developer`, Node del repo, 11-12-2026.

## Rojo antes del arreglo (tests S3 añadidos primero)

`npx vitest run packages/core/tests/published-extension.test.ts` (antes de tocar `src/`):

```text
Test Files  1 failed (1)
     Tests  9 failed | 9 passed (18)
```

Los 9 nuevos (fuente S3 + rutas) fallan — `s3ExtensionSource`/`publishedZipKey`/`extensionSource` no existen;
los 9 de sistema de ficheros pasan intactos.

## Verde después

`npx vitest run packages/core/tests/published-extension.test.ts`:

```text
 Test Files  1 passed (1)
      Tests  18 passed (18)
```

`npm run typecheck` (workspaces + raíz): OK. `npm test` (incluye `pretest` build):

```text
 Test Files  33 passed (33)
      Tests  479 passed (479)
```

`~/.local/libexec/x86-host-runtime/company-duplicados`: «Sin duplicación nueva.» (jscpd, umbral 12 líneas).

## Criterios (00-spec.md de INFRA-1727)

- C1: no aplica a esta PR — es el test `nextBuild` del repo de la extensión (pieza 1, ya fusionada: PR 28/29, build 256 publicado).
- C2: **mecanismo** cubierto y probado — `/download`, `/download/artifact.zip` y `/download/latest.json` leen
  `extension/latest.json` y `extension/builds/<build>/…zip` del bucket (test con GetObject simulado: latest válido
  → servido, zip byte-idéntico al del build; test de cableado con el SDK real contra un endpoint S3 simulado).
  La medida en vivo contra `browser-mcp.lan` es tras la pieza 3 (imagen + ExternalSecret + pin), como fija el orden de fusión.
- C3: no aplica al servidor (monotonía la garantiza el publicador, pieza 1); el servidor sirve el `build` que dice `latest.json`.
- C4: no aplica a esta PR — se mide en el pod chrome tras la pieza 3.
- C5: **lado servidor** cubierto — publicado = servido sin tocar el pod ni copiar zips (el servidor ya no depende del PVC
  para `/download` cuando `BROWSER_EXTENSION_S3_BUCKET` está definido); la comprobación «solo con el merge» se mide tras la pieza 3.
- C6: `ARCHITECTURE.md` §2 y §5 actualizados: de qué vive `/download` ahora (bucket, claves, caché, 503, credencial de solo lectura).

## Comportamiento verificado por tests

- `latest.json` cacheado en memoria 60 s (segunda llamada no repite GetObject) y zip cacheado por build inmutable.
- Latest inválido o clave ausente (NoSuchKey) = «nada publicado» (404); 403 de OVH (clave ausente sin ListBucket) =
  fallo de fuente → 503 en las tres rutas; zip ausente con latest presente = 503. Nunca el zip embebido de la imagen.
- Sin `BROWSER_EXTENSION_S3_BUCKET`, las rutas de ficheros quedan byte a byte como estaban (los 9 tests previos pasan sin tocarlos).
- La inyección de `config.json` (`patchZipConfig`) se aplica sobre el buffer descargado (test: zip servido con
  `config.json` = `{version:1, wsUrl}` con `BROWSER_PUBLIC_WS_URL` definido).
