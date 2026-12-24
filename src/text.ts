import { env } from 'orca'
import type { Failure } from './protocol'

const en = {
  none: 'No requests right now', noneHint: 'When an agent needs a secret, its request appears here.',
  only: 'The value goes to this command only:', command: 'Command', path: 'PATH it runs with', valueOf: (name: string) => `Value of ${name}`,
  stored: 'Already saved. Release it to use it.', save: 'Save for next time', replace: 'Use another value',
  release: 'Release', decline: 'Decline', saved: 'Saved', savedList: 'Saved secrets', forget: 'Delete',
  lost: 'No contact', lostHint: 'This host is not answering. The request may still be open.', expires: 'Expires',
  noStore: 'This computer has no key store, so values cannot be saved.', unreachable: (hosts: string) => `No contact with: ${hosts}`,
  released: (name: string) => `${name} released to this command.`, declined: (name: string) => `${name} declined.`,
  notSaved: (name: string) => `${name} was released, but could not be saved.`,
  errors: {
    gone: 'This request has already ended.', released: 'The value had already been released to this request.',
    changed: 'The request changed after it was shown. Nothing more was sent. Read it again.', busy: 'Still sending the previous answer.', 'no-value': 'Type the value first.',
    'too-long': 'This value is too long.', unreachable: 'The host did not answer. Nothing was sent.',
    rejected: 'The terminal could not open the value. Try again.',
    unconfirmed: 'The terminal did not confirm. The value may have arrived: check the agent before trying again.',
    undeclined: 'The terminal did not confirm that it was declined. The request may still be open.', failed: 'Something went wrong. See the plugin log.'
  } satisfies Record<Failure, string>
}
const pt: typeof en = {
  none: 'Nenhum pedido agora', noneHint: 'Quando um agente precisar de um segredo, o pedido aparece aqui.',
  only: 'O valor vai só para este comando:', command: 'Comando', path: 'PATH com que ele roda', valueOf: (name) => `Valor de ${name}`,
  stored: 'Já está guardado. Libere para usar.', save: 'Guardar para a próxima vez', replace: 'Usar outro valor',
  release: 'Liberar', decline: 'Recusar', saved: 'Guardados', savedList: 'Segredos guardados', forget: 'Apagar',
  lost: 'Sem contato', lostHint: 'Este host não está respondendo. O pedido ainda pode estar aberto.', expires: 'Expira',
  noStore: 'Este computador não tem cofre de chaves, então não dá para guardar valores.', unreachable: (hosts) => `Sem contato com: ${hosts}`,
  released: (name) => `${name} liberado para este comando.`, declined: (name) => `${name} recusado.`,
  notSaved: (name) => `${name} foi liberado, mas não deu para guardar.`,
  errors: {
    gone: 'Este pedido já terminou.', released: 'O valor já tinha sido liberado para este pedido.',
    changed: 'O pedido mudou depois de aparecer. Nada mais foi enviado. Leia de novo.', busy: 'Ainda enviando a resposta anterior.', 'no-value': 'Digite o valor primeiro.',
    'too-long': 'Este valor é longo demais.', unreachable: 'O host não respondeu. Nada foi enviado.',
    rejected: 'O terminal não conseguiu abrir o valor. Tente de novo.',
    unconfirmed: 'O terminal não confirmou. O valor pode ter chegado: confira o agente antes de tentar de novo.',
    undeclined: 'O terminal não confirmou a recusa. O pedido ainda pode estar aberto.', failed: 'Algo deu errado. Veja o log do plugin.'
  }
}
export const text = (): typeof en => (env.locale.toLowerCase().startsWith('pt') ? pt : en)
