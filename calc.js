// 栄養・運動処方の計算エンジン(ブラウザとNodeの両方から使う純粋関数)
import { EXERCISES } from "./exercises.js";

export const KCAL_PER_KG_FAT = 7200;

export const ACTIVITY_LEVELS = {
  sedentary: { factor: 1.2, label: "ほぼ座りっぱなし(デスクワーク・運動なし)" },
  light: { factor: 1.375, label: "軽い活動(通勤で歩く・週1〜2回運動)" },
  moderate: { factor: 1.55, label: "中程度(立ち仕事 or 週3〜4回運動)" },
  active: { factor: 1.725, label: "高い(肉体労働 or ほぼ毎日運動)" },
};

export const GOALS = {
  cut: { label: "減量", defaultRate: 0.5, minRate: 0.25, maxRate: 1.0 },
  maintain: { label: "維持・ボディメイク", defaultRate: 0, minRate: 0, maxRate: 0 },
  bulk: { label: "増量", defaultRate: 0.25, minRate: 0.1, maxRate: 0.5 },
};

// Mifflin-St Jeor式
export function bmr({ sex, age, heightCm, weightKg }) {
  const base = 10 * weightKg + 6.25 * heightCm - 5 * age;
  return Math.round(sex === "male" ? base + 5 : base - 161);
}

export function tdee(profile) {
  const f = ACTIVITY_LEVELS[profile.activity]?.factor ?? 1.375;
  return Math.round(bmr(profile) * f);
}

// 肥満域では総体重ではなくBMI25相当の体重でタンパク質を計算(過大な処方を防ぐ)
function proteinReferenceWeight({ heightCm, weightKg }) {
  const h = heightCm / 100;
  const bmi = weightKg / (h * h);
  return bmi > 30 ? 25 * h * h : weightKg;
}

/**
 * 目標摂取カロリー・PFC・追加運動量を算出。
 * 減量時の赤字は「食事で削る分」と「運動で増やす分」に分ける(exerciseShare)。
 */
export function nutritionPlan(profile) {
  const goal = GOALS[profile.goal] ?? GOALS.maintain;
  const B = bmr(profile);
  const T = tdee(profile);
  const warnings = [];

  let rate = clamp(profile.rateKgPerWeek ?? goal.defaultRate, goal.minRate, goal.maxRate);
  // 減量ペースは体重の1%/週を上限にする
  if (profile.goal === "cut" && rate > profile.weightKg * 0.01) {
    rate = round1(profile.weightKg * 0.01);
    warnings.push(`減量ペースを体重の1%/週(${rate}kg)に抑えました。筋肉の減少とリバウンドを防ぐためです。`);
  }

  const dailyDelta = Math.round((rate * KCAL_PER_KG_FAT) / 7); // 1日あたりの過不足kcal
  let exerciseKcalPerDay = 0;
  let targetKcal = T;

  if (profile.goal === "cut") {
    const share = clamp(profile.exerciseShare ?? 0.3, 0, 0.7);
    exerciseKcalPerDay = Math.round(dailyDelta * share);
    targetKcal = T - (dailyDelta - exerciseKcalPerDay);
  } else if (profile.goal === "bulk") {
    targetKcal = T + dailyDelta;
  }
  // 体重の実績にもとづく補正(weightReview の提案をユーザーが適用した累計)
  const kcalAdjust = Math.round(profile.kcalAdjust ?? 0);
  targetKcal += kcalAdjust;

  const floor = Math.max(B, profile.sex === "male" ? 1500 : 1200);
  if (targetKcal < floor) {
    const shortfall = floor - targetKcal;
    targetKcal = floor;
    exerciseKcalPerDay += shortfall; // 足りない分は運動側に寄せる
    warnings.push(`摂取カロリーが基礎代謝を下回らないよう${floor}kcalを下限にし、不足分は運動で補う設計にしました。`);
  }

  const refW = proteinReferenceWeight(profile);
  const proteinPerKg = { cut: 2.0, maintain: 1.6, bulk: 1.8 }[profile.goal] ?? 1.6;
  const proteinG = Math.round(refW * proteinPerKg);
  const fatG = Math.round(Math.max((targetKcal * 0.25) / 9, profile.weightKg * 0.6));
  const carbsG = Math.max(0, Math.round((targetKcal - proteinG * 4 - fatG * 9) / 4));

  if (profile.age < 18) warnings.push("18歳未満の方は成長期のため、減量・増量は保護者や医師と相談してください。");

  return {
    bmr: B,
    tdee: T,
    goal: profile.goal,
    rateKgPerWeek: rate,
    targetKcal: Math.round(targetKcal),
    proteinG,
    fatG,
    carbsG,
    exerciseKcalPerDay,
    exerciseKcalPerWeek: exerciseKcalPerDay * 7,
    kcalAdjust,
    warnings,
  };
}

// ---------- 体重の振り返りと自動調整 ----------
const ADJUST_DAMPING = 0.5; // 1回で差の半分だけ補正(体重の揺らぎで振れすぎないように)
const ADJUST_MAX = 250; // 1回の補正の上限(kcal/日)
const ON_TRACK_KG = 0.15; // 目標ペースとの差がこれ未満なら順調
const COOLDOWN_DAYS = 7;

function addDays(date, days) {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function average(weights, from, to) {
  const xs = weights.filter((w) => w.date >= from && w.date <= to).map((w) => w.weightKg);
  return { n: xs.length, avg: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null };
}

/**
 * 直近7日と、その前の7日の平均体重を比べ、実際のペースを目標と比較する。
 * 差があれば摂取カロリーの補正を提案する(適用はユーザーが行う)。
 * weights: [{date: "YYYY-MM-DD", weightKg}]
 */
export function weightReview(profile, weights, today) {
  const recent = average(weights, addDays(today, -6), today);
  const prev = average(weights, addDays(today, -13), addDays(today, -7));
  const targetRate = { cut: -1, bulk: 1, maintain: 0 }[profile.goal] * (profile.rateKgPerWeek ?? 0);
  if (recent.n < 3 || prev.n < 3) {
    return {
      enoughData: false,
      targetRate,
      message: `2週間、各週3回以上体重を記録すると、ペースを判定して目標を自動で調整します(今週${recent.n}回・先週${prev.n}回)。`,
    };
  }
  const actualRate = Math.round((recent.avg - prev.avg) * 100) / 100;
  const diff = actualRate - targetRate; // プラス=予定より増えている(または減っていない)
  const fmt = (v) => `${v > 0 ? "+" : ""}${v.toFixed(2)}kg/週`;
  const base = { enoughData: true, actualRate, targetRate, recentAvg: Math.round(recent.avg * 10) / 10 };

  if (Math.abs(diff) < ON_TRACK_KG) {
    return { ...base, onTrack: true, message: `順調です。目標${fmt(targetRate)}に対して実際は${fmt(actualRate)}。このまま続けましょう。` };
  }
  const raw = (-diff * KCAL_PER_KG_FAT) / 7 * ADJUST_DAMPING;
  const kcalDelta = Math.round(clamp(raw, -ADJUST_MAX, ADJUST_MAX) / 10) * 10;
  const situation =
    profile.goal === "cut" ? (diff > 0 ? "予定より減りが遅い" : "予定より減るのが速すぎる(筋肉が落ちやすい)")
    : profile.goal === "bulk" ? (diff > 0 ? "予定より増えるのが速い(脂肪がつきやすい)" : "予定より増えていない")
    : diff > 0 ? "体重が増えている" : "体重が減っている";
  const message = `目標${fmt(targetRate)}に対して実際は${fmt(actualRate)}で、${situation}状態です。`;

  const daysSince = profile.lastAdjustDate ? (new Date(today) - new Date(profile.lastAdjustDate)) / 86400000 : Infinity;
  if (daysSince < COOLDOWN_DAYS) {
    return { ...base, onTrack: false, message: `${message}前回の調整から1週間たったら、効果を見て再判定します。` };
  }
  return {
    ...base,
    onTrack: false,
    message,
    suggestion: { kcalDelta, text: `1日の摂取カロリーを${kcalDelta > 0 ? "+" : ""}${kcalDelta}kcal 調整しましょう。` },
  };
}

// 最大心拍数(Tanaka式)とゾーン
export function heartRateZones(age, restingHr) {
  const max = Math.round(208 - 0.7 * age);
  const zone = (lo, hi) => {
    if (restingHr) {
      // Karvonen法
      const reserve = max - restingHr;
      return [Math.round(restingHr + reserve * lo), Math.round(restingHr + reserve * hi)];
    }
    return [Math.round(max * lo), Math.round(max * hi)];
  };
  return {
    max,
    zone2: zone(restingHr ? 0.5 : 0.6, restingHr ? 0.65 : 0.7),
    hiit: zone(restingHr ? 0.8 : 0.85, restingHr ? 0.9 : 0.95),
  };
}

// METsから正味の消費kcal/分((MET-1)で安静時代謝を除く)
export function netKcalPerMinute(met, weightKg) {
  return ((met - 1) * 3.5 * weightKg) / 200;
}

const SPLITS = {
  2: [["squat", "push_h", "pull_v", "hinge", "core"], ["hinge", "push_v", "pull_h", "lunge", "core"]],
  3: [
    ["squat", "push_h", "pull_v", "core"],
    ["hinge", "push_v", "pull_h", "lunge"],
    ["squat", "push_h", "pull_h", "core"],
  ],
  4: [
    ["push_h", "pull_h", "push_v", "pull_v"],
    ["squat", "hinge", "lunge", "core"],
    ["push_v", "pull_v", "push_h", "pull_h"],
    ["hinge", "squat", "lunge", "core"],
  ],
  5: [
    ["push_h", "push_v", "push_h"],
    ["pull_v", "pull_h", "pull_v"],
    ["squat", "hinge", "lunge", "core"],
    ["push_v", "pull_h", "push_h", "pull_v"],
    ["hinge", "squat", "lunge", "core"],
  ],
};
SPLITS[6] = [...SPLITS[3], ...SPLITS[3]];
const SPLIT_NAMES = { 2: "全身×2", 3: "全身×3", 4: "上半身/下半身", 5: "プッシュ/プル/脚+上下", 6: "全身×6(低ボリューム)" };

function pickExercise(pattern, equipment, used) {
  const order = { gym: ["gym", "dumbbell", "bodyweight"], dumbbell: ["dumbbell", "bodyweight"], bodyweight: ["bodyweight"] }[equipment];
  for (const eq of order) {
    const found = EXERCISES.find((e) => e.pattern === pattern && e.equipment === eq && !used.has(e.id));
    if (found) return found;
  }
  return EXERCISES.find((e) => e.pattern === pattern && order.includes(e.equipment));
}

/**
 * 1週間のトレーニング処方:筋トレ(種目・セット・回数・強度)+有酸素(時間・心拍)
 */
export function trainingPlan(profile, nutrition = nutritionPlan(profile)) {
  const days = clamp(profile.daysPerWeek ?? 3, 2, 6);
  const level = profile.experience ?? "beginner";
  const goal = profile.goal;

  const intensity = {
    beginner: { reps: "8〜12", rpe: "RPE 7(あと3回できる余裕)", pct: "1RMの65〜75%", sets: 3 },
    intermediate: { reps: "6〜10", rpe: "RPE 8(あと2回)", pct: "1RMの70〜80%", sets: 3 },
    advanced: { reps: "5〜8", rpe: "RPE 8〜9(あと1〜2回)", pct: "1RMの75〜85%", sets: 4 },
  }[level];
  // 減量中も重量とボリュームを維持して筋量を守る。増量中はボリュームを増やす
  const setAdj = goal === "bulk" ? 1 : 0;
  const sets = clamp(intensity.sets + setAdj, 2, 5);
  const rest = level === "beginner" ? "90秒" : "2〜3分";

  const sessions = SPLITS[days].map((patterns, i) => {
    const used = new Set();
    const items = patterns.map((p, j) => {
      const ex = pickExercise(p, profile.equipment ?? "gym", used);
      used.add(ex.id);
      const isMain = j < 2 && p !== "core";
      return {
        exerciseId: ex.id,
        name: ex.name,
        sets: p === "core" ? 3 : isMain ? sets : Math.max(2, sets - 1),
        reps: p === "core" ? ex.coreReps ?? "30〜45秒" : isMain ? intensity.reps : "10〜15",
        intensity: p === "core" ? "フォーム優先" : isMain ? `${intensity.rpe} / ${intensity.pct}` : "RPE 7〜8",
        rest: isMain ? rest : "60〜90秒",
      };
    });
    return { day: i + 1, title: `Day ${i + 1}`, items };
  });

  // 筋トレ自体の消費(MET 3.5、1回約50分)
  const strengthKcalPerWeek = Math.round(netKcalPerMinute(3.5, profile.weightKg) * 50 * days);
  const hr = heartRateZones(profile.age, profile.restingHr);

  // 減量時は不足分を有酸素で埋める(ただし健康維持のためWHO推奨の週150分は下回らない)。増量期は控えめに
  let cardioKcalPerWeek = 0;
  let zone2Min = 0;
  let hiitMin = 0;
  const zone2Met = 6.0; // 早歩き〜軽いジョグ/バイク
  const hiitMet = 9.0;
  if (goal === "cut") {
    cardioKcalPerWeek = Math.max(0, nutrition.exerciseKcalPerWeek - strengthKcalPerWeek);
    const hiitShare = level === "beginner" ? 0 : 0.25;
    hiitMin = Math.round((cardioKcalPerWeek * hiitShare) / netKcalPerMinute(hiitMet, profile.weightKg));
    zone2Min = Math.max(150, Math.round((cardioKcalPerWeek * (1 - hiitShare)) / netKcalPerMinute(zone2Met, profile.weightKg)));
    cardioKcalPerWeek = Math.round(netKcalPerMinute(zone2Met, profile.weightKg) * zone2Min + netKcalPerMinute(hiitMet, profile.weightKg) * hiitMin);
  } else {
    zone2Min = goal === "bulk" ? 90 : 150;
    cardioKcalPerWeek = Math.round(netKcalPerMinute(zone2Met, profile.weightKg) * zone2Min);
  }

  const notes = [
    `毎回、前回より「重量+2.5kg」か「回数+1」を目指してください(漸進性過負荷)。${intensity.reps}回の上限を全セットでこなせたら重量を上げます。`,
  ];
  if (zone2Min > 420) notes.push("有酸素が1日60分を超えます。食事側の赤字を増やすか、減量ペースを落とすのも選択肢です。");
  if (goal === "bulk") notes.push("増量期は有酸素を控えめに。心肺機能と食欲維持のため軽めに続けます。");

  return {
    split: SPLIT_NAMES[days],
    daysPerWeek: days,
    sessions,
    strengthKcalPerWeek,
    cardio: {
      kcalPerWeek: cardioKcalPerWeek,
      zone2MinPerWeek: zone2Min,
      zone2PerDay: Math.round(zone2Min / 7),
      zone2Hr: hr.zone2,
      hiitMinPerWeek: hiitMin,
      hiitHr: hr.hiit,
      maxHr: hr.max,
    },
    notes,
  };
}

export function sumMeals(meals) {
  return meals.reduce(
    (acc, m) => ({
      kcal: acc.kcal + (m.total?.kcal ?? 0),
      protein_g: acc.protein_g + (m.total?.protein_g ?? 0),
      fat_g: acc.fat_g + (m.total?.fat_g ?? 0),
      carbs_g: acc.carbs_g + (m.total?.carbs_g ?? 0),
    }),
    { kcal: 0, protein_g: 0, fat_g: 0, carbs_g: 0 }
  );
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, Number(v)));
}
function round1(v) {
  return Math.round(v * 10) / 10;
}

// ---------- トレーニングの漸進性過負荷(ダブルプログレッション) ----------
const WEIGHT_STEP = { gym: 2.5, dumbbell: 1, bodyweight: 0 };

// "8〜12" → [8, 12] / "30〜60秒" → [30, 60, "秒"] / "左右10回" → [10, 10, "回"]
export function parseRange(text) {
  const nums = String(text).match(/\d+/g)?.map(Number) ?? [10];
  return { lo: nums[0], hi: nums[1] ?? nums[0], unit: /秒/.test(text) ? "秒" : "回" };
}

// "90秒" → 90 / "2〜3分" → 120 / "60〜90秒" → 60
export function parseRestSeconds(text) {
  const n = Number(String(text).match(/\d+/)?.[0] ?? 90);
  return /分/.test(text) ? n * 60 : n;
}

export const estimate1RM = (weightKg, reps) => (reps > 0 && weightKg > 0 ? Math.round(weightKg * (1 + reps / 30) * 10) / 10 : 0); // Epley式

/**
 * 前回の記録から今日の目標を決める。
 * item: trainingPlan の種目({ sets, reps })、exercise: 種目ライブラリ、last: 前回の [{ weightKg, reps }]
 * 返り値: { weightKg, reps, sets, note }
 */
export function nextTarget(item, exercise, last) {
  const { lo, hi, unit } = parseRange(item.reps);
  const step = WEIGHT_STEP[exercise.equipment] ?? 0;
  const done = (last ?? []).filter((s) => s.reps > 0);
  if (!done.length) {
    return {
      weightKg: null, reps: hi, sets: item.sets,
      note: step ? `初回です。${hi}回できる軽めの重量から始め、余裕があれば次のセットで重くしましょう。` : `初回です。正しいフォームで${hi}${unit}を目指しましょう。`,
    };
  }
  const weight = Math.max(...done.map((s) => s.weightKg ?? 0));
  const atWeight = done.filter((s) => (s.weightKg ?? 0) === weight);
  const minReps = Math.min(...atWeight.map((s) => s.reps));
  const allTop = atWeight.length >= item.sets && minReps >= hi;
  const fmt = (w) => (w ? `${w}kg×` : "");

  if (allTop) {
    if (step) return { weightKg: Math.round((weight + step) * 10) / 10, reps: lo, sets: item.sets, note: `前回は${fmt(weight)}全セット${hi}${unit}以上できました。今日は+${step}kgに上げて${lo}${unit}以上を目指しましょう。` };
    if (unit === "秒") return { weightKg: null, reps: hi + 10, sets: item.sets, note: `前回は全セット${hi}秒以上キープできました。今日は+10秒に挑戦。` };
    return {
      weightKg: null, reps: hi + 2, sets: item.sets,
      note: exercise.progression ? `全セット${hi}回以上できました。そろそろ「${exercise.progression}」に進むのもおすすめです。` : `全セット${hi}回以上できました。今日は+2回、またはゆっくり下ろして負荷を上げましょう。`,
    };
  }
  if (step && minReps < lo - 2) {
    const lighter = Math.max(step, Math.round((weight * 0.9) / step) * step);
    return { weightKg: lighter, reps: lo, sets: item.sets, note: `前回は${fmt(weight)}${minReps}${unit}と目標(${lo}${unit})に届きませんでした。今日は${lighter}kgに下げてフォームを優先しましょう。` };
  }
  return { weightKg: step ? weight : null, reps: Math.min(hi, minReps + 1), sets: item.sets, note: `前回は${fmt(weight)}${atWeight.map((s) => s.reps).join("・")}${unit}。同じ重さで各セット+1${unit}を目指しましょう。` };
}
