import type { KeyObject } from 'node:crypto'

export type SecretRequest = { name: string; why: string; argv: string[]; cwd: string; seconds: number; key: string }
export type Announcement = { request: SecretRequest; payload: string; closed: boolean; taken: boolean; rejections: number }

export const TITLE: string
export const TAKEN: string
export const REJECTED: string
export const CLOSED: string
export const MAX_REQUEST_BYTES: number
export const MAX_WHY: number
export const MAX_VALUE_BYTES: number
export function validName(name: unknown): name is string
export function createKey(): { publicKey: string; privateKey: KeyObject }
export function encodeRequest(request: SecretRequest): { payload: string; text: string }
export function requestId(payload: string): string
export function findRequest(lines: readonly string[]): Announcement | null
export function seal(value: string, to: Pick<Announcement, 'request' | 'payload'>): string
export function unseal(line: string, privateKey: KeyObject, payload: string): string | null
