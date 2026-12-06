# LectorFR — Lecteur PDF Bilingue (Traduction au défilement)

Extension Chrome (Manifest V3) et lecteur web responsive pour lire des livres et documents PDF en langue étrangère avec **traduction automatique au fil du défilement**.

## Fonctionnalités

- **Traduction automatique au défilement** : seules les pages visibles sont traduites à la volée.
- **Mise en page et styles préservés** : conservation des **titres**, **listes à puces**, **textes en gras et en italique**, **tableaux** (`<table>`) et **blocs de code** (non altérés par la traduction).
- **Export du livre traduit** : téléchargement des pages déjà traduites ou du livre complet au format **HTML hors-ligne** ou **PDF** (via l'impression du navigateur).
- **12 langues populaires** (source et cible) : Français, Anglais, Espagnol, Chinois simplifié, Hindi, Arabe (avec support RTL), Portugais, Bengali, Russe, Japonais, Allemand, Italien.
- **3 modes d'affichage** : *Bilingue* (côte à côte), *Traduction* (mode liseuse), *Original* (PDF seul).
- **Confort de lecture** : thèmes Clair / Sépia / Sombre, taille de police ajustable (`A-` / `A+`), sauvegarde automatique de la dernière page lue.
- **Optimisé mémoire** : recyclage automatique des pages PDF hors écran et regroupement des requêtes de traduction.

---

## Installation sur PC (Chrome / Brave / Edge)

1. Ouvrez `chrome://extensions`
2. Activez le **Mode développeur**
3. Cliquez sur **Charger l'extension non empaquetée** et sélectionnez ce dossier.

---

## Utilisation sur téléphone portable (Android / iPhone)

Chrome sur mobile ne prend pas en charge les extensions. Deux options simples :

1. **En tant que site web mobile (Android & iPhone, recommandé)** : publiez ce dépôt sur **GitHub Pages** (*Settings → Pages → Branch `main` / `/ (root)`*) puis ouvrez directement :
   `https://dohlas.github.io/Traducteur_livre_PDF_via_Extension_navigateur/`
   Sur petit écran, l'interface passe automatiquement en mode liseuse plein écran.
2. **Via un navigateur mobile compatible (Android)** : installez **Kiwi Browser**, compressez ce dossier en `.zip`, puis importez le `.zip` dans *Extensions*.
