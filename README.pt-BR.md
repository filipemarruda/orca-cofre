# Cofre

Um plugin do [Orca](https://github.com/stablyai/orca) para um agente usar um segredo que ele nunca vê.

*[English](README.md)*

O agente pede o segredo dizendo qual comando precisa dele. Um painel no Orca mostra de onde veio o
pedido, o motivo e o comando exato. Você digita o valor e clica em **Liberar**. O comando roda com o
segredo no ambiente, e o agente recebe a saída com o valor mascarado.

```console
$ orca-cofre request NPM_TOKEN --why "publicar a 1.4.0" -- npm publish
orca-cofre: asked for NPM_TOKEN; waiting for the answer in Orca's Cofre panel
...
orca-cofre: NPM_TOKEN: released; the command exited with 0
```

Funciona para agentes no seu computador, no WSL e em todo servidor Orca pareado. Usa a conexão que o
Orca já tem: sem daemon, porta aberta ou token extra.

## Instalar

**1. O plugin**, no computador onde você usa o Orca (1.4.300 ou mais novo):

```bash
orca plugin install filipemarruda/orca-cofre
```

**2. O comando**, em cada máquina Linux ou macOS (ou WSL) onde rodam agentes. Precisa do Node 20 e de
nenhum outro pacote:

```bash
npm install -g github:filipemarruda/orca-cofre
```

**3. Avise seus agentes.** Copie [skills/orca-cofre](skills/orca-cofre/SKILL.md) para a pasta de skills
do agente, ou cole o texto no seu `AGENTS.md`.

## Usar

- Um pedido novo abre o painel e manda uma notificação.
- **Guardar para a próxima vez** deixa o valor no armazenamento criptografado do Orca. O próximo pedido
  com esse nome ainda espera o seu clique. Dá para apagar ou trocar um valor guardado, mas não para ver.
- Só dá para guardar se o computador tiver um cofre de chaves para proteger o valor.
- O pedido expira em 5 minutos, ou no tempo que o agente escolheu.

### Pedidos em segundo plano

Com `--background` o agente não fica esperando. Ele recebe um código e pode encerrar a vez dele; quando
você responde, ou o pedido expira, o resultado chega na conversa dele como mensagem.

```console
$ orca-cofre request NPM_TOKEN --why "publicar a 1.4.0" --background -- npm publish
k7m2x9qd
orca-cofre: asked for NPM_TOKEN; the answer will come to this conversation as a message
$ orca-cofre result k7m2x9qd
{"code":"k7m2x9qd","name":"NPM_TOKEN","state":"done","exit":0,...}
orca-cofre: done, exit 0: released; the command exited with 0
```

- Só funciona dentro de uma conversa de agente do Orca (`ORCA_AGENT_SESSION_ID`).
- Você tem 24 horas para responder (`--timeout`). O comando é encerrado depois de 1 hora (`--run-timeout`).
- O painel conta a partir de quando viu o pedido pela primeira vez, então pode restar menos tempo do
  que ele mostra.
- A saída mascarada fica na máquina do agente, em `~/.local/state/orca-cofre`. O próximo pedido em
  segundo plano apaga os resultados com mais de 7 dias.
- Se essa máquina ou o Orca reiniciar, ou se o Orca estiver fechado quando o pedido terminar, a mensagem
  pode não chegar; `orca-cofre result CODE` ainda diz como ele terminou. Responde `lost` se a máquina
  reiniciou ou se o terminal do pedido foi morto (`kill -9`, falta de memória). Se ele foi morto, um comando
  que você já tinha liberado pode continuar rodando, até além do limite.

## O que ele protege

- O valor fica fora da conversa, do contexto do agente e do histórico do terminal.
- Ele viaja criptografado para uma chave criada só para aquele pedido. A chave está ligada ao comando
  que você viu: se o comando mudar, o valor não abre.
- Você vê o arquivo exato que roda (`/usr/bin/npm`, não só `npm`) e o `PATH` com que ele roda.
- O valor é mascarado na saída do comando, também em base64, hexadecimal, URL e JSON.

## O que ele não protege

- **O comando recebe o segredo.** Se você liberar para um comando que envia ou grava o valor, ele saiu.
  Leia o comando. Se ele roda um script, o script pode fazer qualquer coisa. Os programas
  que ele chama pelo nome vêm do `PATH`: abra **PATH com que ele roda** se puder haver ali uma pasta
  em que você não confia.
- **Não é uma sandbox.** Outro processo do mesmo usuário naquela máquina pode ler o ambiente de um
  comando em execução, ou criar um pedido que parece verdadeiro. Se o comando puser o valor
  nos argumentos de um programa (`curl -H "... $TOKEN"`), outros usuários da máquina também podem vê-lo.
- A máscara cobre codificações comuns. Um comando que transforme o valor de outro jeito pode revelá-lo.
  Um valor com menos de uns 7 caracteres não é mascarado dentro de um base64 maior, como um cabeçalho Basic.

## Limites

- O Orca precisa estar aberto; um servidor sem janela não mostra o painel.
- Agentes em shells nativos do Windows não são suportados. Use o WSL.
- O valor é uma linha de até 8 KB. Espaços em volta dele são removidos. Para um arquivo de chave, guarde o
  base64 dele e decodifique no comando.
- O comando, a pasta e o `PATH` juntos podem ter cerca de 10 KB. Ponha um comando maior em um script.
- Usado no Linux e no WSL. No macOS o comando passa nos mesmos testes, mas ninguém o usou com o app ainda.
- O comando recebe o `PATH` e a pasta do agente, mas não as outras variáveis nem a entrada padrão. Para
  passar uma variável, coloque no comando, onde você a vê: `-- env AWS_PROFILE=dev aws s3 ls`.

## Desenvolver

Veja [Develop](README.md#develop), em inglês.

## Vários campos em um pedido (prévia)

Um pedido pode levar vários campos de uma conta, e uma única resposta preenche todos. Isto precisa da
versão de prévia: `npm install -g github:filipemarruda/orca-cofre#v0.3.0-rc.2`

```bash
orca-cofre request --app github.com --account trabalho --field username=GH_USER --field password=GH_PASS \
  --why "entrar para publicar" -- ./publish.sh
```

- `--field CAMPO=NOME` põe um campo em uma variável. Repita o campo para preencher mais variáveis. Um
  pedido tem de 1 a 8 campos. `--account` é opcional.
- **`username` e `email` não são mascarados na saída**: o agente pode vê-los. Todos os outros são.
- **O painel deste plugin não mostra esses pedidos.** Eles precisam de um programa seu que responda e que
  fale a versão 2 do protocolo em [agent/protocol.mjs](agent/protocol.mjs). As mensagens do comando o chamam
  de "your Cofre page". Ele deve remover os espaços em volta de cada valor, ou a resposta é recusada.
- Todos os valores de uma resposta juntos podem ter até 8 KB.

## Entrar em um site (prévia)

O `fill` digita o login em uma página que o agente deixou aberta e aperta o botão. O agente nunca recebe a
senha: ele fica sabendo se a página foi preenchida, se os campos secretos sumiram e onde a página terminou
(`https`, nome e porta, nunca o endereço inteiro). Está na mesma versão de prévia e também precisa de um
programa seu que responda.

```bash
orca-cofre fill --cdp http://127.0.0.1:9222 --app "Exemplo" --account ana@example.com \
  --field email='#email' --field password='#senha' --submit '#entrar' \
  --why "baixar a fatura" --background
```

- Precisa do Node 22 e de um navegador Chromium (Chrome, Chromium) na mesma máquina, com uma porta local de
  controle: `--remote-debugging-port=9222 --user-data-dir=PASTA`, porque as versões recentes do Chrome ignoram a
  porta sem uma pasta de perfil própria. Só `http://127.0.0.1:PORTA` é aceito.
- A página precisa ser `https` e ficar aberta até você responder, por até 2 horas (`--timeout`). Se a aba
  fechar ou for para outro site, o pedido termina. Com mais de uma aba aberta, escolha uma com `--tab ID`.
- Cada seletor deve achar exatamente um elemento. `password` só vai em campo de senha. Repita um campo para
  preencher mais lugares. Campos dentro de `iframe` ou de shadow DOM não são suportados.
- O pedido leva o endereço que o navegador informou, não um que o agente escreveu. Antes de digitar, o comando
  confere de novo o endereço e os campos: se algo mudou, não preenche nada.
- Um formulário que poria a senha no endereço da página (`GET`) é enviado por `POST`.
- Depois de até 10 segundos, o que ainda estiver na página é apagado, também onde a página o copiou. Os campos
  secretos também são esvaziados quando a página é deixada, para que voltar não os mostre preenchidos.

| Código | Estado | Significado |
|---|---|---|
| 0 | `done` | Preencheu, e os campos secretos sumiram. Só com `username` ou `email` não há nenhum, e o `status` diz isso |
| 1 | `done` | Preencheu, mas os campos secretos continuavam lá, o botão não pôde ser apertado ou a página mudou no meio. O que foi digitado nos campos secretos foi apagado |
| 2 | | Uso errado, ou a página não pode ser preenchida como pedido; ninguém foi consultado |
| 123 | `done` ou `lost` | Pode ter preenchido, mas ninguém viu como terminou. Leia `status`: a página ainda pode ter a senha |
| 124 | `expired` | Ninguém respondeu a tempo |
| 125 | `moved` | O endereço, a aba ou um campo mudou; nada foi preenchido |
| 125 | `lost`, ou nenhum | O navegador, o Orca ou o terminal falhou; nada foi preenchido |
| 126 | `declined` | A pessoa recusou |

Nenhum código prova que o login deu certo. O agente deve olhar a página antes de dizer isso ou de pedir de novo.

**O que ele não protege:** um agente que controla o navegador poderia ler o campo no instante do envio, ou
continuar usando a conta depois de entrar. A proteção é contra acidentes, não contra um agente mal-intencionado
ou enganado por uma página. Leia o endereço antes de responder. Com um pedido aberto, não grave a tela, vídeo,
traces nem o tráfego de rede desse navegador: a senha estaria neles.

[MIT](LICENSE)
