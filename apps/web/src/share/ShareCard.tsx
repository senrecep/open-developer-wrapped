import { SHARE_SIZES, type ShareSize } from "@odw/reports/share";
import type { CardNode } from "./card-layout";
import { CARD_FONT_FAMILY, cardLabel } from "./svg";

// React renderer of the same card nodes svg.ts serializes, so the preview is the image that gets exported. Only SVG
// presentation attributes: no style attribute (CSP style-src 'self'), no image, no link.

export function ShareCard({ nodes, size }: { nodes: readonly CardNode[]; size: ShareSize }) {
  const { width, height } = SHARE_SIZES[size];
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      className={`share-card share-card-${size}`}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={cardLabel(nodes)}
      fontFamily={CARD_FONT_FAMILY}
      data-share-card={size}
    >
      {nodes.map((n, i) => {
        switch (n.type) {
          case "rect":
            return <rect key={i} x={n.x} y={n.y} width={n.w} height={n.h} rx={n.rx} fill={n.fill} />;
          case "circle":
            return <circle key={i} cx={n.cx} cy={n.cy} r={n.r} fill={n.fill} />;
          case "text":
            return (
              <text key={i} x={n.x} y={n.y} fontSize={n.size} fontWeight={n.weight} textAnchor={n.anchor} fill={n.fill}>
                {n.text}
              </text>
            );
        }
      })}
    </svg>
  );
}
