import { defineConfig } from "vite";

// Rutas relativas: la página funciona en cualquier subcarpeta (GitHub Pages la sirve en /nombre-del-repositorio/).
export default defineConfig({ base: "./" });
