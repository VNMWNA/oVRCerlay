// 設定の 1 項目の定義。初期値と、受け付ける値を一緒に書く
import { normalizeShortcut } from './shortcuts.ts'

export interface Field<T> {
  readonly initial: T
  /** 受け付けられない値なら undefined。数値は範囲に収める */
  parse(value: unknown): T | undefined
  /** 画面からまとめて書き換えられない項目。それぞれ専用の操作でだけ変える */
  readonly isProtected?: boolean
}

export interface RangeField extends Field<number> {
  readonly min: number
  readonly max: number
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

export const flag = (initial: boolean): Field<boolean> => ({
  initial,
  parse: (value) => (typeof value === 'boolean' ? value : undefined)
})

export const range = (initial: number, min: number, max: number): RangeField => ({
  initial,
  min,
  max,
  parse: (value) => (isNumber(value) ? Math.min(max, Math.max(min, value)) : undefined)
})

export const integer = (initial: number, min: number, max: number): RangeField => ({
  initial,
  min,
  max,
  parse: (value) => (isNumber(value) ? Math.round(Math.min(max, Math.max(min, value))) : undefined)
})

/** 画面上の位置。null は未設定 */
export const position = (): Field<number | null> => ({
  initial: null,
  parse: (value) => (value === null ? null : isNumber(value) ? Math.round(value) : undefined)
})

export const choice = <const T extends string | number>(initial: NoInfer<T>, options: readonly T[]): Field<T> => ({
  initial,
  parse: (value) => options.find((option) => option === value)
})

export const text = (): Field<string> => ({
  initial: '',
  parse: (value) => (typeof value === 'string' && value.length <= 4096 ? value : undefined)
})

/** 決まった形の文字列。空は未設定 */
export const code = (pattern: RegExp): Field<string> => ({
  initial: '',
  parse: (value) => (typeof value === 'string' && (value === '' || pattern.test(value)) ? value : undefined)
})

export const shortcut = (initial: string): Field<string> => ({
  initial,
  parse: (value) => (typeof value === 'string' ? (normalizeShortcut(value) ?? undefined) : undefined)
})

export const protect = <T>(field: Field<T>): Field<T> => ({ ...field, isProtected: true })
