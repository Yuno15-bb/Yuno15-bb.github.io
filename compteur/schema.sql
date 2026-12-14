-- Une ligne = une page vue. Aucune adresse IP, aucun identifiant qui survive à l'onglet.
-- `visite` : numéro tiré au hasard par l'onglet, oublié quand on le ferme.
-- `duree`  : temps actif en millisecondes, onglet visible (pause après 2 min sans geste).
-- `debut`  : heure d'arrivée, en millisecondes depuis 1970 (UTC).
CREATE TABLE IF NOT EXISTS vues (
  id         TEXT PRIMARY KEY,
  visite     TEXT NOT NULL,
  page       TEXT NOT NULL,
  provenance TEXT NOT NULL DEFAULT '',
  appareil   TEXT NOT NULL DEFAULT '',
  pays       TEXT NOT NULL DEFAULT '',
  debut      INTEGER NOT NULL,
  duree      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS vues_debut ON vues (debut);
