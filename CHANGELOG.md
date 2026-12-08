# Changelog

## 1.0.1 — 2026-12-05

- Corrigida a pré-visualização local: o middleware estático recebe o caminho relativo à pasta clonada.
- Adicionado `site-mirror-runtime.js` a cada cópia para reescrever URLs dinâmicos de imagens, vídeos, áudio, fontes, `fetch` e XHR.
- Captura de recursos de rede observados durante a navegação.
- Activação de previews por lightbox, hover e controlos explícitos.
- Detecção de vídeos declarados em `window.TEMPLATES`, `data-xv` e atributos comuns de media.
- Fallback WebM → MP4, incluindo alias local para preservar a lógica do site.
- Nome do ZIP e da pasta de armazenamento baseado no domínio original.
- Teste de sintaxe dedicado ao runtime bridge.

## 1.0.0

- Primeira versão do crawler e da interface local.
