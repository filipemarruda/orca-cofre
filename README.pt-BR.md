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
versão de prévia: `npm install -g github:filipemarruda/orca-cofre#v0.3.0-rc.1`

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

[MIT](LICENSE)
