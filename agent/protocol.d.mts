import type { KeyObject } from 'node:crypto'

type Command = { why: string; argv: string[]; cwd: string; path: string; seconds: number; key: string }
/** Version 1: one value, by the name of its variable. */
export type SecretRequest = { v: 1; name: string } & Command
/** Version 2: fields of an account of an app, each for one or more variables. */
export type FieldsRequest = { v: 2; use: 'command'; app: string; account: string; fields: { name: string; env: string[] }[] } & Command
type Unversioned = Omit<SecretRequest, 'v'> & { v?: 1 }
export type Announcement = { request: SecretRequest | FieldsRequest; payload: string; closed: boolean; taken: boolean; rejections: number }

export const TITLE: string
export const TAKEN: string
export const REJECTED: string
export const CLOSED: string
export const MAX_REQUEST_BYTES: number
export const MAX_WHY: number
export const MAX_VALUE_BYTES: number
export const LINGER_MS: number
export function validRequest(request: Omit<Unversioned, 'key'> | Omit<FieldsRequest, 'key'>): boolean
export function isVisible(field: string): boolean
export function labelOf(request: Pick<Unversioned, 'v' | 'name'> | Pick<FieldsRequest, 'v' | 'app' | 'account'>): string
export function orcaResult(stdout: string): any
export function createKey(): { publicKey: string; privateKey: KeyObject }
export function encodeRequest(request: Unversioned | FieldsRequest): { payload: string; text: string }
export function requestId(payload: string): string
export function findRequest(lines: readonly string[]): Announcement | null
export function seal(value: string, to: Pick<Announcement, 'request' | 'payload'>): string
export function unseal(line: string, privateKey: KeyObject, payload: string): string | null
export function readAnswer(request: Pick<FieldsRequest, 'fields'>, text: string | null): Record<string, string> | null
