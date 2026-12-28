import { useId } from "react";
import { tagCategories } from "../../../domain/model";
import { TAGS } from "../../../domain/tags";

/** 種類（タグ）を選ぶチップ。施設と体験に分けて並べる */
export function TagChips({ selected, onToggle }: { selected: readonly string[]; onToggle: (id: string) => void }) {
  const id = useId();
  return tagCategories.map((category) => (
    <div key={category} className="tag-group" role="group" aria-labelledby={`${id}-${category}`}>
      <strong id={`${id}-${category}`}>{category === "facility" ? "どんな場所" : "できること"}</strong>
      <div className="chip-row">
        {TAGS.filter((t) => t.category === category).map((t) => (
          <label key={t.id} className={selected.includes(t.id) ? "chip is-active" : "chip"}>
            <input
              type="checkbox"
              className="visually-hidden"
              checked={selected.includes(t.id)}
              onChange={() => onToggle(t.id)}
            />
            {t.label}
          </label>
        ))}
      </div>
    </div>
  ));
}

export function toggleTagId(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((t) => t !== id) : [...ids, id];
}

export function sameTagIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}
