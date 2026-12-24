import { atom, Badge, Button, Callout, Card, Checkbox, CodeView, Collapsible, EmptyState, Heading, Input, List, ListItem, plugin, read, RelativeTime, Row, set, Stack, Text, update, type PanelContext } from 'orca'
import type { Answer, Failure, Pending, Snapshot } from './protocol'
import { text } from './text'

/** What the person did so far on one card. It exists only while the request does. */
type Draft = { value: string; save: boolean; replace: boolean; sending: boolean }
const EMPTY: Draft = { value: '', save: false, replace: false, sending: false }

const data = atom<Snapshot>({ pending: [], saved: [], unreachable: [], canSave: false })
const drafts = atom<Record<string, Draft>>({})
const note = atom<{ tone: 'success' | 'warning' | 'danger'; text: string } | null>(null)

const draftOf = (id: string) => read(drafts)[id] ?? EMPTY
const edit = (id: string, change: Partial<Draft>) => update(drafts, (all) => ({ ...all, [id]: { ...(all[id] ?? EMPTY), ...change } }))
const asksValue = (request: Pending) => !request.saved || draftOf(request.id).replace

function show(snapshot: Snapshot): void {
  set(data, snapshot)
  const open = new Set(snapshot.pending.map((request) => request.id))
  update(drafts, (all) => Object.fromEntries(Object.entries(all).filter(([id]) => open.has(id))))
}

async function send(request: Pending, done: string, unanswered: Failure, act: () => Promise<Answer>): Promise<void> {
  edit(request.id, { sending: true })
  const answer = await act().catch((): Answer => ({ ok: false, error: unanswered }))
  if (!answer.ok) {
    edit(request.id, { sending: false })
    set(note, { tone: 'danger', text: text().errors[answer.error] })
    return
  }
  edit(request.id, EMPTY)
  set(note, answer.notSaved ? { tone: 'warning', text: text().notSaved(request.name) } : { tone: 'success', text: done })
}
function release(request: Pending): Promise<void> | void {
  const { value, save } = draftOf(request.id)
  const typed = asksValue(request)
  if (typed && !value) return set(note, { tone: 'danger', text: text().errors['no-value'] })
  return send(request, text().released(request.name), 'unconfirmed', () => plugin.request('cofre.release', { id: request.id, value: typed ? value : null, save }))
}
const decline = (request: Pending) =>
  send(request, text().declined(request.name), 'failed', () => plugin.request('cofre.decline', { id: request.id }))

async function forget(name: string): Promise<void> {
  const answer = await plugin.request('cofre.forget', { name }).catch((): Answer => ({ ok: false, error: 'failed' }))
  if (!answer.ok) set(note, { tone: 'danger', text: text().errors[answer.error] })
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('cofre.changed', show))
  plugin.request('cofre.list').then(show, () => set(note, { tone: 'danger', text: text().errors.failed }))
}

function RequestCard({ request }: { request: Pending }) {
  const t = text()
  const draft = draftOf(request.id)
  return (
    <Card title={request.name} description={request.why}>
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Badge>{request.host}</Badge>
          {request.reachable ? null : <Badge tone="warning">{t.lost}</Badge>}
          <Text muted size="xs">{t.expires} <RelativeTime at={request.until} /></Text>
        </Row>
        {request.reachable ? null : <Text size="xs" tone="warning">{t.lostHint}</Text>}
        <Text size="xs" muted>{t.only}</Text>
        <CodeView code={request.command} label={t.command} wrap />
        <Text muted size="xs">{request.cwd}</Text>
        <Collapsible title={t.path}><Text muted size="xs">{request.path.split(':').join('\n')}</Text></Collapsible>
        {asksValue(request) ? (
          <Stack gap="sm">
            <Input label={t.valueOf(request.name)} type="password" value={draft.value} onChange={(value: string) => edit(request.id, { value })} />
            {read(data).canSave ? <Checkbox label={t.save} checked={draft.save} onChange={(save: boolean) => edit(request.id, { save })} /> : null}
          </Stack>
        ) : (
          <Row gap="xs" justify="between">
            <Text size="sm">{t.stored}</Text>
            <Button variant="ghost" size="sm" onPress={() => edit(request.id, { replace: true })}>{t.replace}</Button>
          </Row>
        )}
        <Row gap="xs" justify="end">
          <Button variant="ghost" disabled={draft.sending} onPress={() => decline(request)}>{t.decline}</Button>
          <Button variant="solid" tone="accent" disabled={draft.sending} onPress={() => release(request)}>{t.release}</Button>
        </Row>
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const t = text()
  const { pending, saved, unreachable, canSave } = read(data)
  const last = read(note)
  return (
    <Stack gap="md">
      {last ? <Callout tone={last.tone}>{last.text}</Callout> : null}
      {pending.length ? pending.map((request) => <RequestCard key={request.id} request={request} />) : <EmptyState title={t.none} description={t.noneHint} />}
      {pending.length && !canSave ? <Text muted size="xs">{t.noStore}</Text> : null}
      {saved.length ? <Heading level={3}>{t.saved}</Heading> : null}
      {saved.length ? (
        <List label={t.savedList}>
          {saved.map((name) => (
            <ListItem key={name} title={name}>
              <Button variant="ghost" size="sm" onPress={() => forget(name)}>{t.forget}</Button>
            </ListItem>
          ))}
        </List>
      ) : null}
      {unreachable.length ? <Text muted size="xs">{t.unreachable(unreachable.join(', '))}</Text> : null}
    </Stack>
  )
}
