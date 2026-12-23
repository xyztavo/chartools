# Chartools

**Live:** https://chartools.gustavocluna81.workers.dev

**Conversor nos dois sentidos entre [osu!mania](https://osu.ppy.sh/), [Quaver](https://quavergame.com/) e [Friday Night Funkin'](https://www.newgrounds.com/portal/view/770371) (Psych Engine)** — direto no navegador, sem upload, sem build e sem instalação.

| Origem ↓ / Destino → | osu!mania | Quaver | FNF (Psych Engine) |
| --- | --- | --- | --- |
| **osu!mania** (`.osu`, `.osz`) | — | `.qua`, `.qp` | `.json`, `.zip` |
| **Quaver** (`.qua`, `.qp`) | `.osu`, `.osz` | — | `.json`, `.zip` |
| **FNF** (`.json`, `.zip`) | `.osu`, `.osz` | `.qua`, `.qp` | — |

A aba do formato de origem fica desabilitada; as outras duas ficam disponíveis. Se o chart veio de um pacote com várias dificuldades (`.osz`, `.qp` ou `.zip`), aparece a opção **Exportar todas as dificuldades**: um único `.qp`, `.osz` ou `.zip` é gerado com todas elas de uma vez. Tudo é processado localmente; os únicos códigos de terceiros são o [JSZip 3.10.1](https://github.com/Stuk/jszip), o [js-yaml 4.1.0](https://github.com/nodeca/js-yaml) e o [wasm-media-encoders 0.7.0](https://github.com/arsnyder16/wasm-media-encoders) (codificador OGG Vorbis em WebAssembly, usado no fluxo do YouTube), vendorizados em `vendor/`. A interface tem um visual de **HUD arcade**: superfícies de tinta escura, textura de triângulos (Quaver), halftone (FNF), rosa do osu! e um gradiente-assinatura ciano → azul → rosa → lime. As fontes são Chakra Petch (títulos), Archivo (texto) e Space Mono (dados), todas SIL OFL em `assets/fonts/`.

A conversão Quaver → osu! usa como referência o [qua3osu](https://github.com/IceDynamix/qua3osu): modos de SV (compensado por BPM, direto ou ignorado), offset de áudio padrão de -23 ms e tratamento de SV/BPM extremos.

## Rodando

Os módulos usam ES Modules, então é preciso servir por HTTP (não abra `index.html` via `file://`).

```bash
node dev-server.mjs          # http://localhost:5180/
node dev-server.mjs 8080     # outra porta
```

O servidor de desenvolvimento é estático, sem dependências, e envia `Cache-Control: no-store`. Ele também responde `POST /api/chart`, `POST /api/youtube` e `GET /api/youtube/audio` localmente usando os mesmos módulos do Worker — então os fluxos de MP3 e YouTube funcionam em `localhost:5180`.

**Produção (Cloudflare Workers):** o site é publicado com `node cloudflare/deploy.mjs` (Wrangler autenticado). O Worker serve os arquivos estáticos via binding `ASSETS`, a API `/api/chart` e as rotas do YouTube (`/api/youtube`, `/api/youtube/audio` e `/api/youtube/thumbnail`); a versão atual está em https://chartools.lunai.monster (domínio próprio configurado como Custom Domain no wrangler, além de https://chartools.gustavocluna81.workers.dev). Sem o Worker (hospedagem puramente estática), upload de MP3 e link do YouTube não têm API de geração; o resto continua funcionando.

Testes:

```bash
npm test        # 79 testes: parsers, conversões, SV/offset, lotes, DSP do MP3, gerador de rascunho, API, YouTube, capas/thumbnails e ZIPs
npm run check   # checagem de sintaxe dos módulos
```

## Como usar

1. **Adicione um chart.** Arraste (ou selecione) um dos formatos aceitos:
   - **osu!mania:** `.osu` ou `.osz` (um `.osz` pode trazer várias dificuldades);
   - **Quaver:** `.qua` ou `.qp` (um `.qp` pode trazer várias dificuldades);
   - **FNF:** `.json` (chart do Psych Engine/base) ou `.zip` (pacote de mod com um ou mais charts).
2. **Áudio e fundo opcionais.** Se o chart vier solto, arraste também o áudio (`.mp3`, `.ogg`, `.wav`) e a imagem de fundo (`.png`, `.jpg`, `.jpeg`, `.webp`, `.bmp`, `.gif`) com os nomes referenciados pelo chart. Dentro de `.osz`, `.qp` ou `.zip` os arquivos são encontrados sozinhos (case-insensitive, inclusive em subpastas). Para charts FNF, `Inst.ogg`, `Inst.mp3` ou `Inst.wav` soltos também são aceitos.
3. **Confira a prévia.** O canvas mostra as notas já adaptadas para o formato de saída; a barra percorre o mapa e o player toca o áudio original.
4. **Escolha uma das duas abas de saída**, ajuste as opções e baixe. O download começa na hora e o cartão de resultado permite baixar de novo.
5. **Várias dificuldades de uma vez.** Quando o chart selecionado pertence a um pacote com mais de uma dificuldade, os três painéis mostram a caixa **Exportar todas as dificuldades (N)** — ligada por padrão. Com ela marcada, o botão principal baixa um único `.qp`, `.osz` ou `.zip` com todas as dificuldades do pacote; desmarcada, baixa só a dificuldade selecionada. Os botões secundários (`.qua`, `.json`, `.osu`) sempre exportam apenas o chart selecionado.

O botão **Carregar exemplo** adiciona o exemplo de osu!mania. No estado vazio também há exemplos prontos de **Quaver** e **FNF**, gerados e relidos pelo próprio conversor — úteis para testar as seis direções sem precisar de arquivo externo (eles não têm áudio, então pacotes `.qp`/`.osz`/`.zip` ficam sem áudio ou desabilitados).

## MP3 / YouTube → 5 dificuldades 4K (beta, sem LLM)

No painel **MP3 / YouTube → rascunho 4K** da biblioteca você pode arrastar um `.mp3` (ou `.ogg`/`.wav`) ou colar um link do YouTube. O fluxo é:

1. **Decodificação local:** o navegador decodifica o áudio com Web Audio (`OfflineAudioContext`), mistura para mono e reamostra para 11.025 Hz. O arquivo de áudio **não é enviado** para lugar nenhum.
2. **Análise de DSP no navegador** (`js/audio-analysis.js`, puro JS):
   - STFT de 1024 amostras / hop 256 com fluxo espectral por banda (kick 28–170 Hz, corpo 170–620 Hz, médio 620–2300 Hz, agudo 2300–5450 Hz);
   - BPM por autocorrelação do envelope de ataques com comb de até 12 harmônicos, busca de 65–200 BPM em passos de 0,1, refinamento local até 0,002 e correção de meio/dobro de tempo (ex.: 75 → 150, 92,3 → 184,6; faixas de hardtekk ~200–240 BPM travadas em metade do tempo são dobradas quando os contratempos de 8º têm tanta energia de kick quanto os tempos — assim pop de ~113 BPM com hats nos contratempos não é dobrado por engano);
   - fase da grade de beats por varredura de offset maximizando o alinhamento com o envelope;
   - picos de onset com proeminência adaptativa (mínimo ~70 ms entre ataques), normalizados em força e bandas `kick`/`snare`/`high`/`mid`.
3. **API `POST /api/chart`:** só as features compactas (BPM, offset, duração e a lista de ataques com força/bandas) vão para o Worker. Ele usa `shared/chart-gen.mjs`, um gerador **determinístico e baseado em regras** (zero chamadas a LLM, zero chaves, **sem long notes**):
   - alinha a fase da grade de 16 avos aos ataques detectados (a fase do estimador de beats pode variar dezenas de ms) e quantiza os ataques na grade de cada perfil;
   - mede a **energia local** (ataques ao redor de ±2 beats) e só preenche padrões onde a música está ativa; em trechos calmos ou só com voz entram apenas ataques fortes detectados (com limiar por perfil) — sem enxurrada de notas inventadas;
   - **padrões fixos por perfil** (posições dentro de um compasso de 4 beats, nada de sorteio): semínimas sempre presentes nas partes ativas; colcheias e semicolcheias entram conforme o perfil e a energia do trecho;
   - **acordes em kicks (estilo hardstyle/hardtekk):** todo kick detectado vira **nota dupla**; em trechos com kick contínuo (energia de kick alta ao redor do beat — four-on-the-floor, hardstyle, hardtekk) os beats viram acordes mesmo quando o detector não marcou um kick individual, intercalando os hits com os streams. **Triplas** só em kicks fortes em tempos fortes (downbeat/backbeat): Normal uma por compasso, Denso uma por compasso, Insano pode dar tripla nos dois tempos fortes do compasso (uma em cada). Um acento forte de caixa também vira dupla em Denso/Insano. Depois de um acorde, o preenchimento de 16º seguinte é omitido para a densidade não explodir;
   - **colunas (lido dos mapas de referência — Bass Slut, R4V3 B0Y, Pika Girl, Feel The Melody):** os exemplos reais nunca mantêm uma escada (“cobra”) por mais de 4 notas; os runs têm mediana 2, quebram com saltos de 2–3 colunas (~15–25%), jacks curtos (~5–10%) e acordes. O gerador segue a mesma regra: escadas curtas (2–4 notas, limite por perfil), quebra com salto ±2/±3 ou jack curto, notas isoladas na coluna menos usada e acordes em pares complementares (`[0,3]`, `[1,2]`, `[0,2]`, `[1,3]`) saindo de lados alternados — tudo determinístico e balanceado;
   - **perfis (alvo em notas/beat):** **Iniciante** 1,20 (só semínimas + kicks em dupla), **Leve** 1,80 (8ºs parciais + kicks em dupla), **Normal** 2,65 (8ºs + dois pickups de 16º por compasso + triplas raras em downbeats fortes), **Denso** 3,45 (8ºs + rajadas de 16º nos tempos 2 e 4 + triplas em kicks fortes), **Insano** 4,20 (streams contínuos de 16º onde a música está energética, kicks em dupla/tripla e escadas curtas quebradas por acordes/saltos/jacks). Na prática: 1:04 de hardtekk a ~200 BPM ficou com ~950 notas no Insano (antes 323); ~1:45 a 185 BPM ~1500 notas; a referência Bass Slut (214 s, 175 BPM) tem 969–2693 notas nas 5 dificuldades;
   - **resultado:** só taps (nenhum hold), então nenhuma nota precisa ser segurada.
4. **Resultado:** **5 rascunhos 4K de uma vez** (Iniciante, Leve, Normal, Denso, Insano), com o áudio anexado, tocando na prévia e incluído automaticamente nos `.qp`/`.osz`/`.zip`. Por padrão o rascunho selecionado é o Normal; **Exportar todas as dificuldades** leva os 5 juntos num único pacote. O título vem do nome do arquivo (ou do vídeo); artista fica `Desconhecido` (ou o canal do YouTube) e mapper `Chartools MP3`/`Chartools YouTube`.
5. **Capa / thumbnail:** se o MP3 tiver capa embutida (ID3v2 APIC/PIC), ela vira o **fundo** dos 5 rascunhos (e do rascunho extra do **Gerar só esta**); no YouTube, a thumbnail do vídeo (`/api/youtube/thumbnail`) faz o mesmo. A imagem entra no pool de assets e vai junto no `.qp`, `.osz`, `.zip` do FNF e no envio para o **Testar no Quaver Web** — o Quaver Web mostra a capa como banner do mapset. Sem capa, os rascunhos ficam sem fundo.
6. **Gerar só esta:** a análise fica em cache na memória; troque a densidade no seletor e clique em **Gerar só esta** para criar outro rascunho daquela dificuldade sem recalcular.

### YouTube

Colar um link (`youtube.com/watch?v=…`, `youtu.be/…`, `/shorts/…`, `/live/…` ou o ID de 11 caracteres) dispara o mesmo pipeline:

1. `POST /api/youtube` no Worker resolve o vídeo via InnerTube tentando os clientes em ordem: **Android VR 1.60.19** (o que devolve URLs de áudio que baixam de verdade), **iOS**, visionOS, TV embarcado, Web embarcado, MWEB e WEB — com um `visitorData` novo e fallback automático quando o YouTube pede "confirme que você não é um bot". Cada stream candidato é **testado com um Range `bytes=0-`** antes de ser escolhido (URLs que respondem 403, como as do cliente Android VR 1.65, são descartadas). A resposta traz título, canal, duração, `thumbnailProxyUrl` e a `proxyUrl` de mesmo domínio; o Worker só faz proxy de URLs `*.googlevideo.com`.
2. O navegador baixa a thumbnail (`GET /api/youtube/thumbnail?id=…`, que tenta `maxresdefault` → `sddefault` → `hqdefault` e aceita só imagens `i.ytimg.com`) e o áudio pelo proxy (`GET /api/youtube/audio?u=…`, com Range), decodifica em PCM estéreo 44,1 kHz e converte para **OGG Vorbis** com o `wasm-media-encoders` vendorizado — o resultado entra no mesmo fluxo do MP3 como um arquivo `.ogg`, então os pacotes exportados levam áudio que Quaver, osu! e FNF tocam, e a thumbnail vira o fundo dos 5 rascunhos.
3. O áudio do vídeo fica no navegador; só metadados, o stream e a thumbnail passam pelo Worker. Como o YouTube limita IPs de datacenter, alguns vídeos (especialmente clipes de gravadora) ainda podem responder "confirme que você não é um bot" em todos os clientes — nesse caso tente outro vídeo ou envie o MP3.

O endpoint `POST /api/chart` aceita `density` (um rascunho) ou `densities` (lista, até 8; por padrão o site pede as 5). Aceita apenas `POST`, corpo JSON de até 512 KB, no máximo 8000 onsets. Erros de validação voltam como JSON `{ "error": "..." }` com status 400/405/413/422.

**Limitações do rascunho:** é um ponto de partida para editar no jogo, não um chart final. Só 4K e taps (sem holds); os padrões vêm só dos onsets detectados (sem intenção melódica/estrutura verso/refrão), então a densidade máxima depende dos ataques que a análise encontra, BPM/offset podem errar em faixas ambíguas ou sem percussão clara, e MP3 muito longo (>40 MB) é bloqueado. No YouTube, vídeos com bot-check persistente, transmissões ao vivo e vídeos privados/regionais não são suportados. Se um dia valer usar um LLM (OpenRouter) para refinar padrões/estrutura, o gancho natural é depois da análise — hoje não é necessário nem usado.

## O que cada origem fornece

### osu!mania → modelo interno

- `Mode: 3`; `CircleSize` define as teclas (1–18); coluna = `floor(x * teclas / 512)`.
- Taps e holds (`type & 128`), incluindo bits de combo.
- Linhas vermelhas viram BPM (`60000 / beatLength`); linhas verdes viram SV (`-100 / beatLength`). O parser aceita também o formato antigo sem a coluna `uninherited`.
- Metadados, `PreviewTime`, `AudioFilename` e o primeiro evento de fundo `0,0,"arquivo"` de `[Events]`.

### Quaver → modelo interno

- `.qua` é lido como YAML com o js-yaml (o mesmo schema usado pelo cliente/loader do Quaver).
- `Mode: Keys4`/`Keys7` (e valores legados `1`/`2`/`KeysN`); se `Mode` faltar, infere pelas lanes. Lanes fora do modo são ignoradas.
- `TimingPoints` (`StartTime`, `Bpm`; `StartTime` omitido = 0) e `SliderVelocities` (`StartTime`, `Multiplier`). Em horários duplicados, o último vence.
- `HitObjects`: `Lane` 1-indexada, `StartTime` (omitido = 0), `EndTime` opcional para holds.
- `Title`, `Artist`, `Creator`, `DifficultyName`, `Source`, `Tags`, `SongPreviewTime`, `AudioFile`, `BackgroundFile`.
- `.qp` é aberto como ZIP e todos os `.qua` encontrados viram charts na biblioteca, compartilhando áudio/fundo do pacote.

### FNF (Psych Engine) → modelo interno

- Aceita o JSON embrulhado em `{"song": {...}}` ou sem embrulho, no formato de seções do Psych Engine 0.6–1.x e do FNF base (`notes: [{ sectionNotes, sectionBeats | lengthInSteps, changeBPM, bpm, ... }]`).
- **Os dois lados viram 4K.** Cada `noteData` 0–7 é dobrado em `noteData % 4` (esquerda/baixo/cima/direita). Notas do oponente e do jogador na mesma coluna e no mesmo instante são mescladas (o hold mais longo vence) e a quantidade de colisões aparece na interface.
- Holds: `[tempo, noteData, sustainMs]` vira `start`/`end`. Notas de evento legadas (`noteData` negativo) são ignoradas.
- **BPM:** `song.bpm` é o BPM base; cada seção com `changeBPM: true` gera um ponto de BPM no início da seção, calculado por `sectionBeats`/`lengthInSteps` e pelo BPM corrente. O resultado é um timeline compatível com `Conductor.mapBPMChanges()`.
- **Metadados:** `song.song` vira o título; `artist`/`songArtist`/`songCredit` (se existirem) viram artista; `creator`/`mapper` viram mapper; `difficulty` (se existir) ou o nome do arquivo definem a dificuldade. Nos pacotes `.zip`, o áudio é procurado em `songs/<slug>/Inst.{ogg,mp3,wav}` (também com prefixo `assets/`), em outras pastas `<slug>/Inst.*` ou ao lado do chart; se houver um único chart e um único `Inst.*` no ZIP, ele é usado.
- **Não suportado:** o formato *ChartData v2* do FNF oficial 0.3+ (`notes: { default: [{ t, d, l }] }`). Ele é detectado e rejeitado com uma mensagem explicando o motivo.

## O que cada saída gera

### Quaver (`.qua` / `.qp`)

- **Modo:** `Keys4` ou `Keys7`. Origem 4K/7K é preservada; outras contagens (5K, 6K, 8K…) oferecem `Keys4` ou `Keys7` com mapeamento proporcional pelo centro da coluna e desempate simétrico:
  - 7K → 4K: `[0, 0, 1, 2, 2, 3, 3]`
  - 6K → 4K: `[0, 0, 1, 2, 3, 3]`
  - 5K → 4K: `[0, 1, 2, 2, 3]`
  - 5K → 7K: `[0, 2, 3, 4, 6]`
  - Notas que caem na mesma coluna e no mesmo instante são mescladas (hold mais longo vence); a quantidade de colisões aparece na interface.
- **`.qua`:** YAML achatado como nos mapsets oficiais (`AudioFile`, `SongPreviewTime`, `BackgroundFile`, `Mode`, metadados, `TimingPoints`, `SliderVelocities`, `HitObjects`). Strings são sempre citadas com escape seguro. `HitObjects` usam `Lane` 1-indexada; holds levam `EndTime`.
- **SV:** pontos de SV viram `SliderVelocities` (`StartTime`, `Multiplier`). O checkbox *Preservar SV* permite omiti-los.
- **`.qp`:** ZIP com tudo na raiz — um `<Dificuldade>.qua` por dificuldade exportada, áudio e fundo (quando existem). Nomes de `.qua` e de mídia são desduplicados (`audio.ogg`, `audio-2.ogg`). No lote, cada chart 4K/7K mantém seu modo nativo (um `.qp` pode ter `Keys4` e `Keys7` juntos); charts de outras contagens usam o modo escolhido no painel. Áudio é obrigatório para gerar `.qp`; o `.qua` avulso funciona sem ele.

### osu!mania (`.osu` / `.osz`)

- **Formato v14, `Mode: 3`.** O writer mantém as colunas atuais (origem Quaver 4K/7K ou FNF 4K). `CircleSize` recebe a contagem de teclas e as coordenadas `x` seguem `floor((coluna + 0.5) * 512 / teclas)` — 4K: `64, 192, 320, 448`; 7K: `36, 109, 182, 256, 329, 402, 475`.
- **SV — três modos** (inspirados no qua3osu):
  - **Compensar BPM (padrão):** SVs dentro de `0,01x–10x` viram linhas verdes normais. Fora disso, o excesso é movido para um ponto de BPM sintético (ex.: BPM 120 com SV 20x → BPM 240 com SV 10x), preservando `BPM × SV`; o ponto sintético usa meter 1000 e `omit first barline` para não poluir as barlines, e as barlines são ressincronizadas na próxima medida real.
  - **Passar SV:** BPMs e SVs originais vão direto; o osu! limita os multiplicadores a `0,01x–10x` por conta própria. SV ≤ 0 vira `0,01x` com aviso.
  - **Ignorar SV (normalizado):** só linhas vermelhas, sem SVs.
  - Casos extremos seguem o qua3osu: BPM 0 vira beat length `100000000000`; SV negativo/zero em modo compensado vira uma compensação de BPM `1e-6` + SV `0,01x` (com aviso para SV negativo).
- **Offset de áudio:** aplicado a notas, holds, timing points, SVs e `PreviewTime`. O padrão é **-23 ms quando a origem é Quaver** (o Quaver mede o tempo pela onda e o osu! de ouvido, como no qua3osu); para origem FNF o padrão é **0 ms**. O campo aceita qualquer valor entre -5000 e 5000 ms.
- **Dificuldade e mapper (opcional):** `OD` e `HP` (0–10, padrão 8) e um nome de mapper para sobrescrever o `Creator` (também usado no nome do arquivo).
- **Metadados:** `Title`/`TitleUnicode`, `Artist`/`ArtistUnicode`, `Creator`, `Version`, `Source`, `Tags`, `PreviewTime` e `[Events]` com o fundo. Quebras de linha em metadados viram espaços; `PreviewTime` desconhecido vira `-1`; `BeatmapID: 0`, `BeatmapSetID: -1`.
- **`.osz`:** ZIP com um `.osu` por dificuldade (`<Artista> - <Título> (<Mapper>) [<Dificuldade>].osu`) + áudio + fundo na raiz. No lote, todos os `.osu` compartilham o áudio/fundo do chart selecionado e nomes duplicados ganham `(2)`, `(3)`… Áudio é obrigatório para `.osz`; o `.osu` avulso funciona sem ele (referenciando o nome original do áudio).

### FNF / Psych Engine (`.json` / `.zip`)

- **Só 4K por lado.** Qualquer chart é adaptado para 4 colunas (mesmo mapeamento proporcional). Todas as notas vão para o lado do jogador: `noteData` 0–3 e `mustHitSection: true`.
- **Formato `psych_v1` compatível com engines antigas.** O JSON inclui `format: "psych_v1"`, `sectionBeats` (Psych 1.0+) e `lengthInSteps` (engines antigas). Como as notas usam `0–3` com `mustHitSection: true`, a mesma convenção vale para Psych 1.0, Psych 0.6/0.7 e o FNF base, sem depender de conversão.
- **Seções e BPM:** cada seção tem 16 steps (4 beats), exceto a última antes de uma mudança de BPM ou do fim do chart. Mudanças de BPM abrem uma nova seção com `changeBPM: true` e `bpm` atualizado, de modo que o `Conductor.mapBPMChanges()` cai no tempo esperado. Mudanças mais próximas que meio step de 1/16 são absorvidas; se a primeira era de BPM for curta demais para gerar uma seção, o BPM seguinte vira o BPM base desde o início (a seção 0 nunca fica com BPM diferente de `song.bpm`).
- **Holds:** a duração em ms é preservada no JSON, mas o Psych renderiza o corpo em steps do BPM da seção — pequenos arredondamentos visuais são normais.
- **Metadados extras opcionais:** o JSON inclui `artist`, `creator` e `difficulty` no objeto `song`. Engines FNF ignoram campos desconhecidos; o Chartools usa esses campos ao reler o chart (inclusive para restaurar créditos em ida e volta). Charts FNF de terceiros sem esses campos entram como `Artista: Desconhecido` / mapper `Desconhecido` e dificuldade inferida do nome do arquivo (`song-hard.json` → `Hard`, `data/song/hard.json` → `Hard`, `<slug>.json` → `Normal`).
- **Opções:** scroll speed (0,5–10), nome da música (`song`), `player1`, `player2`, `gfVersion`, `stage` e `needsVoices`. Personagens/stage ficam salvos no `localStorage`.
- **`.zip` (uma dificuldade):**

  ```text
  data/<slug>/<slug>.json     chart (dificuldade padrão)
  songs/<slug>/Inst.<ext>     áudio original, quando disponível
  README.txt                  instruções de instalação e avisos
  ```

- **`.zip` (lote, todas as dificuldades):** um único ZIP com um JSON por dificuldade na mesma pasta `data/<slug>/`, compartilhando `songs/<slug>/Inst.<ext>`:
  - a dificuldade chamada **Normal** (ou a primeira do pacote, se não houver Normal) vira `<slug>.json`, o arquivo padrão que o Psych carrega;
  - as demais viram `<slug>-<dificuldade>.json` (ex.: `song-hard.json`, `song-easy.json`), que é exatamente o mapeamento padrão do Psych para Easy/Normal/Hard; versões customizadas como `7K Normal` viram `song-7k-normal.json`; nomes repetidos ganham `-2`, `-3`…;
  - o `README.txt` lista cada dificuldade com seu arquivo, notas e holds, além das instruções de instalação.
  - O `<slug>` segue a regra de `Paths.formatToSongPath()` do Psych (minúsculas, espaços e `~&;<>#` viram `-`, pontuação como `. , ' " % ? !` é removida, parênteses permanecem).
- **Áudio:** o arquivo original é incluído sem transcodificação. O Psych desktop espera `Inst.ogg` (Ogg Vorbis); se o áudio for `.mp3`/`.wav`, o `.zip` inclui `Inst.<ext>` com aviso e o comando `ffmpeg` pronto no `README.txt`. Em `.osz`/`.qp` com `.ogg`, o caminho já sai correto.
- **Vocais:** não são separados nem gerados. `needsVoices` vem como `false`; se você adicionar `Voices.ogg`, mude para `true` no JSON.

## Ida e volta: o que sobrevive

- **Notas, holds e tempos:** preservados em qualquer ciclo de 4K (ex.: osu!mania → Quaver → FNF → osu!mania) dentro dos arredondamentos de ms/step de cada formato.
- **BPM:** pontos de BPM redondos sobrevivem aos ciclos; mudanças muito próximas (< meio step de 1/16) podem ser absorvidas pelo FNF, e o FNF reposiciona mudanças no grid de seções (até meio step de 1/16 do BPM anterior).
- **Colunas:** Quaver ↔ osu!mania preservam 4K/7K. Passar pelo FNF reduz para 4K (com mescla de colisões); não há como voltar a 7K automaticamente.
- **SV:** osu!mania ↔ Quaver preservam SV (no Quaver → osu! escolha o modo desejado); em modo compensado, SVs extremos podem gerar pontos de BPM sintéticos. O FNF não tem conceito de SV, então ele é perdido ao passar por lá (o Quaver → FNF → Quaver volta sem SV, por design).
- **Metadados:** título, artista, mapper, dificuldade, source/tags e preview sobrevivem entre os formatos do Chartools; FNF de terceiros só traz o nome da música. Fundo não é incluído no pacote FNF (não há slot padrão), então FNF → osu/Quaver sai sem fundo.

## Limitações conhecidas

- FNF: apenas 4 colunas por lado e todas as notas no player (não há modo 2 players/dueto); ChartData v2 oficial não é suportado.
- FNF: LNs podem ser quantizados visualmente ao step da seção; o tempo de acerto continua em ms.
- FNF: sem transcodificação de áudio (MP3/WAV → OGG) nem geração de vocais.
- Quaver: apenas `Keys4` e `Keys7`; SV é mapeado de/para linhas verdes. O writer osu! não converte mapas Quaver com `BPMDoesNotAffectScrollVelocity: true` para o formato normalizado (os SVs são tratados como desnormalizados, o padrão do Quaver).
- osu!mania: `CircleSize` de 1 a 18 no writer; na prática os destinos são 4K (FNF) e 4K/7K (Quaver). A assinatura de compasso do Quaver (3/4) não é preservada — o writer usa compasso 4/4 (e 1000 nos pontos sintéticos de compensação).
- No lote multi-dificuldade, todos os charts compartilham o áudio/fundo do chart selecionado; charts de um `.osz`/`.qp` que usem mídias diferentes não são separados automaticamente.
- Mudanças de BPM extremamente próximas (< meio step de 1/16) podem ser absorvidas pela seção seguinte.
- Não há conversão de osu!standard/taiko/catch, storyboards, vídeos, hitsounds customizados ou samples.
- O `.osz`/`.qp`/`.zip` inteiro é lido na memória do navegador; arquivos muito grandes dependem da RAM disponível.

## Estrutura

```text
index.html               interface (HUD arcade, 3 abas de saída, biblioteca, painel MP3, demos)
css/style.css            tema escuro com gradiente-assinatura, triângulos/halftone e acentos por formato
js/osu.js                parser de .osu (puro, sem DOM)
js/quaver.js             parser de .qua (YAML via js-yaml injetado)
js/fnf.js                parser de chart FNF/Psych (objeto/texto, dificuldade)
js/convert.js            modelo canônico + adaptação de colunas + writers .osu, .qua e FNF
js/archive.js            leitura de ZIPs, mídia de .qp/.osz, .osz, .qp e .zip FNF
js/audio-analysis.js     DSP do MP3: STFT, bandas, BPM, fase, picos de onset (puro, testável em Node)
js/mp3.js                decodificação Web Audio + análise + chamada ao /api/chart
js/app.js                estado da interface, prévia em canvas, áudio, MP3, downloads
js/demo.js               chart de exemplo embutido
shared/chart-gen.mjs     gerador determinístico de rascunho 4K v3 (5 perfis, taps only, acordes em kicks, padrões por energia) — usado pelo Worker e pelo dev-server
shared/youtube.mjs       resolução InnerTube + proxy de áudio googlevideo
shared/chart-api.mjs     validação HTTP e handler de POST /api/chart
cloudflare/worker.mjs    Worker: ASSETS + /api/chart + /api/youtube
cloudflare/deploy.mjs    staging + deploy via Wrangler (workers.dev)
assets/fonts/            Chakra Petch (700 normal/itálico), Archivo (variável) e Space Mono (WOFF2, SIL OFL)
assets/favicon.svg       ícone da marca
vendor/jszip.min.js      JSZip 3.10.1 (MIT)
vendor/js-yaml.min.js    js-yaml 4.1.0 (MIT)
vendor/WasmMediaEncoder.min.js  wasm-media-encoders 0.7.0 UMD (MIT)
vendor/ogg.wasm          codificador Ogg Vorbis do wasm-media-encoders (MIT)
fixtures/demo.osu        mesmo chart de exemplo, usado nos testes
tests/core.test.mjs      testes de osu!mania, Quaver e FNF (saída)
tests/reverse.test.mjs   testes dos parsers Quaver/FNF, writer osu!mania, SV/offset e rodadas completas
tests/batch.test.mjs     testes de nomes e pacotes multi-dificuldade (.qp, .osz e .zip FNF)
tests/audio.test.mjs     testes de BPM/offset/onsets sintéticos, gerador de rascunho (5 perfis) e API /api/chart
tests/youtube.test.mjs   testes de parsing de URL, resolução/fallback de clientes, proxy e handlers do YouTube
dev-server.mjs           servidor estático sem dependências + /api/chart e /api/youtube locais
```

Os módulos de núcleo (`osu.js`, `quaver.js`, `fnf.js`, `convert.js`, `archive.js`) não tocam no DOM e podem ser importados diretamente em Node 22+ para automações ou uma CLI futura.
