export type LectScalar = string | number | boolean | null;
export type LectLanguageMap = Record<string, LectScalar>;
export type LectValue = LectScalar | LectLanguageMap | Lect | LectItem[] | Lect[];

export interface Lect {
  [key: string]: LectValue | undefined;
  _type?: string;
  _name?: LectScalar;
  _id?: string;
  _weight?: LectScalar;
  _pointers?: Record<string, LectScalar>;
  _blocks?: Lect[];
  _tags?: Lect[];
}

export type LectItem = Lect;

export function defaultLect(): Lect {
  return {};
}

export function defaultLectItem(): LectItem {
  return {};
}
