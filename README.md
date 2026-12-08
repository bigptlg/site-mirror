# SiteMirror

Aplicação web local em Node.js para arquivar páginas e sites públicos, guardando HTML renderizado, recursos estáticos, media carregada dinamicamente e uma cópia ZIP navegável.

Versão actual: **1.0.1**.

## Requisitos

- Node.js 20.18 ou superior
- pnpm (recomendado) ou npm
- Chromium instalado pelo Playwright

## Instalação

Com pnpm (recomendado):

```bash
pnpm install
pnpm exec playwright install chromium
```

Ou com npm:

```bash
npm install
npx playwright install chromium
```

Se estiveres a usar Linux e o Playwright indicar dependências de sistema em falta:

```bash
pnpm exec playwright install --with-deps chromium
```

## Executar

```bash
pnpm start
```

Com npm: `npm start`.

Abre `http://127.0.0.1:4173` no navegador.

Para desenvolvimento com reinício automático:

```bash
pnpm dev
```

Podes alterar a porta e o endereço de escuta:

```bash
PORT=5050 HOST=127.0.0.1 pnpm start
```

Por segurança, a aplicação escuta apenas em `127.0.0.1` por padrão. Não a exponhas directamente à Internet.

## Modos

### Apenas esta página

- Guarda o HTML já renderizado pelo Chromium.
- Descarrega recursos referenciados pela página e recursos estáticos observados durante o carregamento.
- Analisa CSS para procurar `url(...)` e `@import` e tenta descarregar essas dependências.

### Site completo

- Percorre links internos do mesmo domínio.
- Permite definir o máximo de páginas e a profundidade de navegação.
- Descarrega recursos estáticos encontrados em cada página.
- Activa previews explícitos, hover e lightboxes para detectar media que só é pedida após interacção.
- Detecta listas de vídeos expostas por configurações JavaScript e tenta descarregar WebM, com MP4 como alternativa.
- Reescreve URLs dinâmicos atribuídos por JavaScript para os ficheiros locais.

## Resultado

Cada trabalho cria uma pasta identificada pelo domínio e por um sufixo interno único em `storage/<dominio>--<id>/site`. O ZIP descarregado recebe o nome `<dominio>.zip`. A interface permite:

- pré-visualizar o resultado local;
- descarregar todos os ficheiros num ZIP com o domínio no nome (por exemplo, `exemplo.com.zip`);
- consultar o histórico de trabalhos;
- consultar o relatório `site-mirror-report.json` dentro da cópia.

## Limitações importantes

O SiteMirror cria uma **cópia estática**, não uma réplica do servidor original. Não copia bases de dados, código backend, sessões, APIs privadas, áreas autenticadas, conteúdo protegido ou lógica que dependa de serviços remotos. Conteúdo carregado apenas depois de interacções específicas pode não ser detectado; o SiteMirror activa automaticamente previews comuns, mas não consegue antecipar todos os fluxos proprietários ou dependentes de autenticação. Vídeos transmitidos por streaming, DRM, fontes protegidas e media que não sejam pedidos pelo navegador podem não ser descarregados integralmente.

Os formulários são neutralizados na cópia para evitar submissões acidentais ao site original. Alguns scripts podem continuar a chamar APIs do domínio original; por isso, funcionalidades dinâmicas podem não funcionar offline.

A aplicação limita a navegação de páginas ao mesmo domínio, aplica limites de tamanho por ficheiro e por trabalho e bloqueia destinos locais/privados para reduzir riscos de SSRF. Aplica as regras de `robots.txt` às páginas e aos recursos quando consegue obter essas regras. Não contorna autenticação, paywalls, CAPTCHA, DRM ou outras medidas de protecção.

Utiliza a ferramenta apenas em sites que tens autorização para arquivar. O utilizador é responsável por respeitar direitos de autor, termos de utilização e legislação aplicável.

## Alterações na versão 1.0.1

- Corrigida a rota de pré-visualização local (`/preview/:id/...`).
- Adicionado um bridge local que converte URLs criados em runtime para os recursos arquivados.
- A captura passa a activar lightboxes, previews por hover e fontes de vídeo declaradas em configurações JavaScript.
- Os cartões `data-xv` são reescritos para apontar para WebM/MP4 locais.
- Os downloads e pastas internas passam a usar o domínio como nome.
- O relatório regista também a quantidade de ficheiros de media.

## Verificação

```bash
pnpm check
```
