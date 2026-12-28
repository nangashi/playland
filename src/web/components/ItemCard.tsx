import type { ReactNode } from "react";
import { Link } from "react-router";
import type { ItemCard as ItemCardData } from "../../domain/api";
import { cardFacts } from "../itemFacts";
import { HideButton } from "./HideButton";
import { Photo } from "./Photo";
import { SaveButton } from "./SaveButton";
import { TravelSummary } from "./TravelSummary";

interface Props {
  item: ItemCardData;
  onSavedChange: (itemId: string, saved: boolean) => void;
  onHiddenChange: (itemId: string, hidden: boolean) => void;
  /** 写真の左上に重ねる印（ランキングの順位など） */
  badge?: ReactNode;
}

/** 一覧のカード（横長・高密度）。細かな条件は詳細へ */
export function ItemCard({ item, onSavedChange, onHiddenChange, badge }: Props) {
  return (
    <article className={item.hidden ? "card is-hidden" : "card"}>
      <Link to={`/items/${encodeURIComponent(item.id)}`} className="card-link">
        <div className="card-thumb">
          <Photo media={item.cover} alt="" showKind={false} />
          {badge}
        </div>
        <div className="card-body">
          <h2 className="card-title">{item.title}</h2>
          {item.place && item.place.name !== item.title && <p className="card-place">{item.place.name}</p>}
          {item.child_description && <p className="card-desc">{item.child_description}</p>}
          <p className="card-meta">
            {item.hidden && <span className="tag tag-muted">興味なし</span>}
            {cardFacts(item).map((f) => (
              <span key={f.text} className={`tag tag-${f.tone}`}>
                {f.text}
              </span>
            ))}
            <TravelSummary travel={item.travel} matched={item.matched_modes} />
          </p>
        </div>
      </Link>
      <div className="card-actions">
        <SaveButton itemId={item.id} saved={item.saved} onChange={(next) => onSavedChange(item.id, next)} />
        <HideButton itemId={item.id} hidden={item.hidden} onChange={(next) => onHiddenChange(item.id, next)} />
      </div>
    </article>
  );
}
