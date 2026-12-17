import type { OrderItemImage } from "../../orders/item-media";

/** 管理画面の注文・お店で試着の確認の画面の明細に商品の写真を出すか（ショップの設定 admin_item_images、既定 OFF。配送の設定） */
export const adminItemImages = (settings: Record<string, unknown> | null | undefined) => (settings ?? {})["admin_item_images"] === true;

/** 明細の商品名と写真を返す DB の関数（0196） */
export const ADMIN_ITEM_MEDIA = "0196_admin_item_media";

/** 明細の小さな写真（押すと大きい画像） */
export const ItemThumb = (p: { image: OrderItemImage }) => (
  <a href={p.image.url} target="_blank" rel="noopener noreferrer">
    <img src={p.image.thumb ?? p.image.url} alt="" width={64} height={64} style="object-fit:cover;border-radius:4px" loading="lazy" />
  </a>
);
