# PCB to SVG K40 · v1.6

Aplicación local (Vite) que lee Gerber de PCB Wizard (`.gb0`, `.gb1`, `.gb2`), Excellon `.drl`, el informe `.inf` y ZIP, y genera SVG en mm para láser K40 + ácido férrico.

## Ejecutar
```bash
npm install
npm run dev
```

## Publicar en GitHub Pages
Una sola vez: en GitHub, **Settings → Pages → Source: GitHub Actions**.

Después, cada vez que se suben cambios a `main`, `.github/workflows/publicar.yml` compila la app y actualiza la página. No hay que subir `dist/` ni `node_modules/`.

## Qué hace ahora
- **Contorno real del cobre:** trazas y pads se unen (booleana) y se ensanchan (expansión + kerf/2); se exporta el contorno resultante. Se calcula con un campo de distancia + marching squares, sin dependencias extra (precisión configurable: 0.04 / 0.02 / 0.01 mm).
- **Aislamiento por pasadas:** el grabado vectorial puede repetirse en N pasadas concéntricas, cada una a `separación` mm más lejos del cobre. La franja expuesta mide ≈ kerf + (N−1)·separación; el resto del cobre queda cubierto por la pintura y no se ataca. La separación es la suma de un ajuste fino (0.01 mm) y otro amplio (de 0.1 en 0.1, hasta 3 mm); cualquiera puede ser 0. Con una separación total mayor de 0.30 mm las líneas se recortan al borde de la placa y quedan tiras de cobre entre ellas; el plano de cobre empieza después de la última pasada. Usa separación ≤ kerf para que las pasadas se solapen. Cada pasada va en su grupo `pasada-N`.
- **Raster tradicional:** «Solo relleno de pads y trazas» pinta todo el cobre en negro (con el plano, si está activo), medio kerf más ancho para compensar el haz. Se invierte en K40 Whisperer (Invert Raster Color) o se exporta ya en «Negativo», que solo quema dentro de la placa.
- **Plano de cobre (GND/VCC):** opcional, apagado por defecto. Conecta el cobre sobrante a una red (automática o elegida con un clic), con alivios térmicos en sus pads. Donde dos redes están muy juntas graba una sola línea central para no unirlas, y simula el grabado para avisar de cortos o pads sueltos.
- **Cara trasera (corte):** vista "Trasera (corte)" con contorno de placa y agujeros en rojo (corte), marcas de centro azules para agujeros menores al diámetro mínimo y serigrafía en negro (raster). PCB Wizard no exporta contorno, así que se genera un rectángulo alrededor del cobre + margen (radio de esquina opcional).
- **Dos jobs alineados:** todas las capas comparten el mismo lienzo (tamaño y origen) y se ven desde la cara de trabajo: con la cara inferior todo sale espejado y con la superior nada. Si volteas la placa a mano para la trasera, elige «Orientación opuesta» en Avanzado. Opcional: marcas de registro en ambos y contorno de placa dentro del grabado de cobre (la placa se separa sola con el ácido).
- **Colores K40:** azul = grabado vectorial (contorno de cobre, marcas de centro), negro = raster (serigrafía, relleno opcional de pads), rojo = corte (círculos de taladro, opcional). Cada color va en su propio grupo SVG.
- **Compensación de corte:** ajusta los agujeros y el contorno rojos al ancho real del haz. Con 0 se cortan sobre la línea nominal.
- **Capas:** el `.inf` de PCB Wizard define qué archivo es cada capa (`.gb1` cobre inferior, `.gb2` cobre superior, `.gb3` serigrafía); inclúyelo siempre. También acepta `.gtl/.gbl/.gto/.gbo/.gbr` y nombres de KiCad (ignora máscara, pasta y contorno; suma varios archivos de taladros).
- **Gerber:** formatos `FSDA`/`L`/`T`, unidades mm/pulgadas, aperturas C/R/O, `G54D10`, operaciones modales, arcos G02/G03 (G74/G75) y regiones G36/G37.
- **Excellon:** tamaños de broca desde el `.drl` o el `.inf`; decimales con autodetección contra los pads.
- **Exportación limpia:** sin cuadrícula ni fondo, en milímetros.
- **Precisión:** los contornos se desvían menos de 0.01 mm del ideal en «Normal»; si la placa es demasiado grande para la precisión pedida, se avisa en el informe. El paso de la K40 es de 0.0254 mm.
- **Tema** claro u oscuro, con botón en la cabecera.

## Límites conocidos
- Polaridad clara (`LPC`), macros de apertura (`AM`) y coordenadas incrementales no están soportados (se avisa en el informe).
- Arcos y regiones están probados solo con ejemplos sintéticos.
- Valida siempre escala, espejo y aislamiento con una probeta antes de usar la placa final.
