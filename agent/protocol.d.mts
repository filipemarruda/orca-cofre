import type { KeyObject } from 'node:crypto'

type Asked = { why: string; cwd: string; seconds: number; key: string }
type Command = Asked & { argv: string[]; path: string }
/** Version 1: one value, by the name of its variable. */
export type SecretRequest = { v: 1; name: string } & Command
/** Version 2: fields of an account of an app, each for one or more variables. */
export type FieldsRequest = { v: 2; use: 'command'; app: string; account: string; fields: { name: string; env: string[] }[] } & Command
/** Version 2: fields of an account of a site, each for one or more places, by selector, of a page at `origin`. */
export type SiteRequest = { v: 2; use: 'site'; origin: string; app: string; account: string; fields: { name: string; to: string[] }[]; submit: string } & Asked
type Unversioned = Omit<SecretRequest, 'v'> & { v?: 1 }
export type Announcement = { request: SecretRequest | FieldsRequest | SiteRequest; payload: string; closed: boolean; taken: boolean; moved: boolean; rejections: number }

export const TITLE: string
export const TAKEN: string
export const MOVED: string
export const REJECTED: string
export const CLOSED: string
export const MAX_REQUEST_BYTES: number
export const MAX_WHY: number
export const MAX_VALUE_BYTES: number
export const LINGER_MS: number
export function validRequest(request: Omit<Unversioned, 'key'> | Omit<FieldsRequest, 'key'> | Omit<SiteRequest, 'key'>): boolean
export function isOrigin(text: unknown): boolean
export function isVisible(field: string): boolean
export function labelOf(request: Pick<Unversioned, 'v' | 'name'> | Pick<FieldsRequest, 'v' | 'app' | 'account'>): string
export function orcaResult(stdout: string): any
export function createKey(): { publicKey: string; privateKey: KeyObject }
export function encodeRequest(request: Unversioned | FieldsRequest | SiteRequest): { payload: string; text: string }
export function requestId(payload: string): string
export function findRequest(lines: readonly string[]): Announcement | null
export function seal(value: string, to: Pick<Announcement, 'request' | 'payload'>): string
export function unseal(line: string, privateKey: KeyObject, payload: string): string | null
export function readAnswer(request: { fields: { name: string }[] }, text: string | null): Record<string, string> | null
