-- Un vecteur par ligne de description distincte (un crédit, un lien, un code, une phrase de présentation),
-- du même encodeur que les entrées. Les descriptions répètent les mêmes lignes d'une vidéo à l'autre : la
-- ligne n'est encodée qu'une fois, sous l'empreinte de son texte (`src/core/description-search.ts`).
-- Remplie et encodée par `npm run embed` (et par la mise à jour du corpus), comme les autres vecteurs.
-- Quelques milliers de lignes : la recherche les parcourt toutes, sans index.
CREATE TABLE description_lines (
  text_hash text PRIMARY KEY,
  text text NOT NULL,
  embedding halfvec(2560)
);
