import { motion } from "framer-motion";
import { GlassCard } from "@/components/layout/GlassCard";
import {
  Eye,
  Map,
  GitBranch,
  SearchCheck,
  Clapperboard,
  BadgeCheck,
  Wand2,
  Activity,
  Network,
  ShieldCheck,
  Split,
} from "lucide-react";

/**
 * The runtime story, told as a product feature: SketchMotion's intelligence
 * is seven reasoning steps routed through the BTL Runtime, with the receipts
 * (live ledger, dual endpoints, failover, verification) shown to the user
 * instead of hidden behind "AI magic".
 */

const reasoningSteps = [
  {
    icon: Eye,
    code: "plan.vision",
    tier: "Vision",
    description:
      "Reads every frame's actual pixels before planning — subjects, camera, and continuity anchors, not just your notes.",
  },
  {
    icon: Map,
    code: "plan.synthesis",
    tier: "Planning",
    description:
      "Turns grounded frame analyses into a scene map, shot plan, continuity cues, and render strategy.",
  },
  {
    icon: GitBranch,
    code: "plan.revision",
    tier: "Revision",
    description:
      "Applies your revision notes as a reasoned diff on the previous plan — not a from-scratch rewrite.",
  },
  {
    icon: SearchCheck,
    code: "plan.lint",
    tier: "Continuity",
    description:
      "A second model cross-examines the plan for prop, lighting, and character drift before you commit.",
  },
  {
    icon: Clapperboard,
    code: "polish.director",
    tier: "Vision",
    description:
      "Authors the polish render's edit prompt from your sketch, with invariants the renderer must keep.",
  },
  {
    icon: BadgeCheck,
    code: "polish.verify",
    tier: "Vision",
    description:
      "Scores the render against your sketch, 0–100 on composition, subjects, and camera — and auto-corrects failures.",
  },
  {
    icon: Wand2,
    code: "video.prompt",
    tier: "Prompting",
    description:
      "Compiles the storyboard's beats and saved direction into the exact motion prompt the video renderer receives.",
  },
];

const receipts = [
  {
    icon: Activity,
    title: "Live ledger on every board",
    description:
      "Tokens, cost, cache hits, and failovers stream into the board header in realtime. No hidden AI spend.",
  },
  {
    icon: Network,
    title: "Both runtime endpoints in production",
    description:
      "Reasoning is served over /v1/chat/completions and /v1/responses, with automatic per-call transport fallback.",
  },
  {
    icon: Split,
    title: "Failover, not failure",
    description:
      "Every tier has a cross-provider fallback model. A dead model degrades a step — it never derails your session.",
  },
  {
    icon: ShieldCheck,
    title: "Spend protection at the edge",
    description:
      "Verified sign-in, atomic per-user and per-IP rate windows, and whole-app daily caps guard every AI call.",
  },
];

const containerVariants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: { staggerChildren: 0.08 },
  },
};

const itemVariants = {
  hidden: { opacity: 0, y: 20 },
  visible: { opacity: 1, y: 0, transition: { duration: 0.5 } },
};

export function RuntimeSection() {
  return (
    <section id="runtime" className="py-24 px-6">
      <div className="max-w-7xl mx-auto">
        <motion.div
          className="text-center mb-14"
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.5 }}
        >
          <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-white/10 backdrop-blur-sm border border-white/20 mb-6">
            <Activity className="w-4 h-4 text-sm-magenta" />
            <span className="text-sm font-medium text-white">Powered by the BTL Runtime</span>
          </div>
          <h2 className="font-display font-extrabold text-4xl md:text-5xl text-white leading-tight mb-4">
            The Runtime is the director.{" "}
            <span className="gradient-text">Renderers are the hands.</span>
          </h2>
          <p className="text-lg text-white/70 max-w-3xl mx-auto">
            Every creative decision in SketchMotion — seven distinct reasoning steps across six
            model tiers — runs through the BTL Runtime. It writes the prompt going into every
            render and judges the pixels coming out. Swap a renderer and the invoice changes;
            the intelligence doesn't.
          </p>
        </motion.div>

        <motion.div
          className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mb-14"
          variants={containerVariants}
          initial="hidden"
          whileInView="visible"
          viewport={{ once: true, margin: "-80px" }}
        >
          {reasoningSteps.map((step) => (
            <motion.div key={step.code} variants={itemVariants}>
              <GlassCard className="p-5 h-full">
                <div className="flex items-center gap-3 mb-3">
                  <div className="w-9 h-9 rounded-lg bg-gradient-to-br from-sm-purple/40 to-sm-magenta/40 flex items-center justify-center shrink-0">
                    <step.icon className="w-4.5 h-4.5 text-white" />
                  </div>
                  <div className="min-w-0">
                    <code className="block text-sm font-semibold text-white truncate">
                      {step.code}
                    </code>
                    <span className="text-xs uppercase tracking-wide text-sm-magenta/90">
                      {step.tier} tier
                    </span>
                  </div>
                </div>
                <p className="text-sm text-white/70 leading-relaxed">{step.description}</p>
              </GlassCard>
            </motion.div>
          ))}
        </motion.div>

        <motion.div
          className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4"
          variants={containerVariants}
          initial="hidden"
          whileInView="visible"
          viewport={{ once: true, margin: "-80px" }}
        >
          {receipts.map((receipt) => (
            <motion.div key={receipt.title} variants={itemVariants}>
              <GlassCard className="p-5 h-full">
                <receipt.icon className="w-5 h-5 text-sm-magenta mb-3" />
                <h3 className="font-semibold text-white mb-2">{receipt.title}</h3>
                <p className="text-sm text-white/60 leading-relaxed">{receipt.description}</p>
              </GlassCard>
            </motion.div>
          ))}
        </motion.div>
      </div>
    </section>
  );
}
