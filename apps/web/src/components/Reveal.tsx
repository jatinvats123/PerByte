import { motion, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";
import { cx } from "./ui.tsx";

/** Fades content up as it enters the viewport, once. Static under reduced motion. */
export function Reveal({ children, delay = 0, className }: { children: ReactNode; delay?: number; className?: string }) {
  const reduce = useReducedMotion();
  return (
    <motion.div
      // min-w-0: as a grid or flex item it must be able to shrink below its content's width.
      className={cx("min-w-0", className)}
      initial={reduce ? false : { opacity: 0, y: 20 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.25 }}
      transition={{ duration: 0.6, delay, ease: [0.16, 1, 0.3, 1] }}
    >
      {children}
    </motion.div>
  );
}
