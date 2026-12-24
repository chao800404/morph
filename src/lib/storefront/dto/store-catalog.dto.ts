export interface StoreProductListItemDTO {
  id: string;
  title: string;
  handle: string;
  subtitle: string | null;
  description: string | null;
  thumbnailUrl: string | null;
  collectionId: string | null;
  collectionTitle: string | null;
  updatedAt: string;
}

export interface StoreProductAssetDTO {
  id: string;
  name: string;
  url: string;
  /** The picture's own size in pixels, where the library knows it. */
  width?: number | null;
  height?: number | null;
}

export interface StoreProductDetailDTO extends StoreProductListItemDTO {
  assets: StoreProductAssetDTO[];
  options: Array<{
    id: string;
    title: string;
    values: Array<{ id: string; value: string }>;
  }>;
  variants: Array<{
    id: string;
    title: string;
    sku: string | null;
    allowBackorder: boolean;
    availableQuantity: number;
    optionValueIds: string[];
    assets: StoreProductAssetDTO[];
    price: {
      currencyCode: string;
      amount: number;
      originalAmount: number;
      priceListType: "sale" | "override" | null;
    } | null;
  }>;
}

export interface StoreCollectionDTO {
  id: string;
  title: string;
  handle: string;
  description: string | null;
}

export interface StoreCategoryDTO {
  id: string;
  name: string;
  handle: string;
  description: string;
  parentCategoryId: string | null;
  rank: number;
}
