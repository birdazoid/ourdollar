import { useLocalSearchParams, useRouter } from 'expo-router';
import { Trash2, X } from 'lucide-react-native';
import { useEffect, useMemo, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import IconCelebrate from '@/assets/icons/icon-celebrate.svg';
import { Button } from '@/components/button';
import { Card } from '@/components/card';
import { CategoryGlyph } from '@/components/category-glyph';
import { ConfirmDialog, type ConfirmState } from '@/components/confirm-dialog';
import { FieldLabel, MoneyInput, TextField } from '@/components/inputs';
import { Segmented } from '@/components/segmented';
import { Switch } from '@/components/switch';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { PressableScale } from '@/components/pressable-scale';
import { Palette, Radius, Spacing } from '@/constants/theme';
import { useSession } from '@/lib/auth';
import { haptic } from '@/lib/haptics';
import { showToast } from '@/lib/toast';
import { TX_CATEGORIES, txCategoryById } from '@/lib/categories';
import { useHousehold } from '@/lib/household';
import { catchUpBalance, fmt } from '@/lib/money';
import {
  useCatchUpEntries,
  useEnvelopes,
  useFunSettings,
  useGoals,
  useMembers,
  useTransactionMutations,
  useTransactions,
  type TransactionInput,
} from '@/lib/queries';
import type { IncomeDestination } from '@/lib/types';
import { dayHeading, getWeek, todayISO } from '@/lib/week';
import { newId } from '@/lib/ids';

type TxType = 'expense' | 'income';

export default function AddExpenseScreen() {
  const router = useRouter();
  // Fall back to Week when there's no history to pop (e.g. a web reload).
  const goBack = () => (router.canGoBack() ? router.back() : router.replace('/week'));
  // This entry's id, fixed for as long as the form is open. A save whose reply
  // was lost can then be retried without logging the money twice.
  const [draftId] = useState(newId);
  // What the first income save sent, to notice if a retry differs from it.
  const firstIncomeAttempt = useRef<string | null>(null);
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { householdId, household } = useHousehold();
  const { session } = useSession();
  const members = useMembers(householdId);
  const transactions = useTransactions(householdId);
  const envelopes = useEnvelopes(householdId);
  const funSettings = useFunSettings(householdId);
  const goals = useGoals(householdId);
  const catchUp = useCatchUpEntries(householdId);
  const catchUpOwed = catchUpBalance(catchUp.data);
  const txMut = useTransactionMutations(householdId);
  const weekStart = household?.week_start_day ?? 0;
  const funEnabled = funSettings.data?.enabled ?? false;

  const editing = (transactions.data ?? []).find((t) => t.id === id) ?? null;
  const isEdit = !!editing;

  const currentMemberId =
    (members.data ?? []).find((m) => m.account_id === session?.user.id)?.id ??
    members.data?.[0]?.id ??
    null;

  const wk = useMemo(() => getWeek(0, weekStart), [weekStart]);
  const weekDays = wk.days;

  const [amount, setAmount] = useState(editing ? String(editing.amount) : '');
  const [label, setLabel] = useState(editing?.label ?? '');
  const [category, setCategory] = useState<string | null>(editing?.category ?? null);
  const [memberId, setMemberId] = useState<string | null>(editing?.member_id ?? currentMemberId);
  const [type, setType] = useState<TxType>(editing?.type ?? 'expense');
  const [isFun, setIsFun] = useState(editing?.is_fun_money ?? false);
  const [day, setDay] = useState(editing?.occurred_on ?? todayISO());
  const [incomeDest, setIncomeDest] = useState<IncomeDestination>(
    (editing?.income_destination as IncomeDestination) ?? 'this_week'
  );
  const [destGoalId, setDestGoalId] = useState<string | null>(null);
  const [showSug, setShowSug] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);

  // members load async, so currentMemberId is null on first render — adopt it as
  // the default "who" once it resolves (unless the user already picked someone).
  useEffect(() => {
    if (memberId == null && currentMemberId) setMemberId(currentMemberId);
  }, [currentMemberId, memberId]);

  // Merchant autosuggest from past transaction labels.
  const suggestions = useMemo(() => {
    const q = label.trim().toLowerCase();
    if (!q) return [];
    const seen = new Map<string, { label: string; category: string | null; amount: number }>();
    for (const t of transactions.data ?? []) {
      const key = (t.label ?? '').toLowerCase();
      if (!t.label || !key.startsWith(q) || key === q || seen.has(key)) continue;
      seen.set(key, { label: t.label, category: t.category, amount: t.amount });
    }
    return [...seen.values()].slice(0, 4);
  }, [label, transactions.data]);

  const amountNum = Number(amount);
  // What the form is still waiting for, in the order it asks for things.
  const missing = !(amountNum > 0)
    ? 'Enter an amount'
    : label.trim() === ''
      ? type === 'income'
        ? "Add where it's from"
        : 'Add where you spent it'
      : !category
        ? 'Pick a category'
        : 'Pick a goal';
  const valid =
    amount !== '' &&
    amountNum > 0 &&
    label.trim() !== '' &&
    !!category &&
    (type !== 'income' || incomeDest !== 'goal' || !!destGoalId);

  // Envelope hint: if the picked category is a planned one, show what's left in
  // it this week so the spender sees the bucket at the moment of spending.
  const activeEnv = category ? (envelopes.data ?? []).find((e) => e.category === category) : null;
  const envSkipped = !!activeEnv && activeEnv.skipped_week_start === wk.start;
  const catSpentThisWeek = activeEnv
    ? (transactions.data ?? [])
        .filter(
          (t) =>
            t.type === 'expense' &&
            !t.is_fun_money &&
            t.category === category &&
            t.occurred_on >= wk.start &&
            t.occurred_on <= wk.end &&
            t.id !== editing?.id
        )
        .reduce((a, t) => a + t.amount, 0)
    : 0;
  const envRemaining = activeEnv ? activeEnv.weekly_amount - catSpentThisWeek : 0;

  /**
   * Which pot this expense will actually come out of, worked through for the
   * amount being typed. "Where does this money come from?" is the question in
   * the spender's head right now, and stating the balance alone didn't answer
   * it. The un-enveloped case is spelled out too — knowing what DOESN'T come
   * out of a planned category is half of understanding the system.
   */
  const spendSource = (() => {
    if (type !== 'expense' || isFun || !category) return null;
    const catName = txCategoryById(category).name;

    if (!activeEnv) {
      return { tone: 'free' as const, title: 'Comes out of free to spend', detail: `${catName} isn't a planned category.` };
    }
    if (envSkipped) {
      return {
        tone: 'free' as const,
        title: 'Comes out of free to spend',
        detail: `${catName} is planned, but it's skipped this week.`,
      };
    }
    const budget = activeEnv.weekly_amount;
    if (envRemaining <= 0) {
      return {
        tone: 'over' as const,
        title: 'Comes out of free to spend',
        detail: `${catName} is already ${fmt(-envRemaining)} past its ${fmt(budget)}.`,
      };
    }
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      return {
        tone: 'planned' as const,
        title: `Comes out of ${catName}`,
        detail: `${fmt(envRemaining)} left of ${fmt(budget)} this week.`,
      };
    }
    const after = Math.round((envRemaining - amountNum) * 100) / 100;
    return after >= 0
      ? {
          tone: 'planned' as const,
          title: `Comes out of ${catName}`,
          detail: `${fmt(envRemaining)} left, ${fmt(after)} after this.`,
        }
      : {
          tone: 'over' as const,
          title: `Comes out of ${catName}`,
          detail: `This goes ${fmt(-after)} past the ${fmt(budget)}. The extra comes out of free to spend.`,
        };
  })();

  /**
   * Where arriving money should go.
   *
   * Money used to land in spending by default, in one of two places depending
   * on which screen you happened to use: on the week it raised that week, in
   * Setup it raised every week of the month. Neither let you say "this isn't
   * for spending", so selling something to dig out of a hole made the app
   * announce you had MORE to spend.
   *
   * These mirror the rollover prompt's options on purpose. Money arriving and
   * money left over are the same question, and the app already asked it well
   * in one place and not at all in the other.
   */
  const typed = Number.isFinite(amountNum) && amountNum > 0 ? amountNum : 0;
  // How much room the picked goal still has, so the same spillover warning
  // applies there: a goal can't bank past its target either.
  const pickedGoal = (goals.data ?? []).find((g) => g.id === destGoalId);
  const goalRoom = pickedGoal
    ? Math.max(0, Math.round((pickedGoal.target_amount - pickedGoal.saved_amount) * 100) / 100)
    : null;

  const destinations: { value: IncomeDestination; label: string; sub: string }[] = [
    ...(catchUpOwed > 0
      ? [
          {
            value: 'catch_up' as const,
            label: 'Toward catch-up',
            // Spells out the split when the money is more than you're behind
            // by, so the spillover is expected rather than a surprise.
            sub:
              typed > catchUpOwed
                ? `Clears all ${fmt(catchUpOwed)} you're behind. The other ${fmt(typed - catchUpOwed)} goes to this week.`
                : `Puts ${fmt(typed || catchUpOwed)} toward the ${fmt(catchUpOwed)} you're behind. Your week doesn't change.`,
          },
        ]
      : []),
    {
      value: 'this_week' as const,
      label: "This week's spending money",
      sub: 'Raises what you can spend this week.',
    },
    ...((goals.data ?? []).length
      ? [
          {
            value: 'goal' as const,
            label: 'Toward a savings goal',
            sub:
              goalRoom != null && typed > goalRoom
                ? `Finishes that goal with ${fmt(goalRoom)}. The other ${fmt(typed - goalRoom)} goes to this week.`
                : 'Goes straight into a goal. Your week doesn’t change.',
          },
        ]
      : []),
    {
      value: 'emergency_fund' as const,
      label: 'Toward the emergency fund',
      sub: 'Set aside for when something goes wrong. Your week does not change.',
    },
    {
      value: 'month' as const,
      label: 'Spread across the month',
      sub: 'Raises every remaining week a little, rather than one.',
    },
  ];

  /**
   * Leaves the screen only once the write has actually landed.
   *
   * This is the app's main data-entry path, and it used to fire the mutation
   * and navigate in the same breath. A failed save then looked identical to a
   * successful one: the form closed and the expense simply never existed. On
   * failure the form now stays exactly as typed, so trying again is one tap
   * rather than re-entering everything from memory in a car park.
   */
  async function save() {
    const input: TransactionInput = {
      member_id: memberId,
      amount: amountNum,
      category,
      label: label.trim(),
      type,
      is_fun_money: type === 'expense' && funEnabled ? isFun : false,
      occurred_on: day,
      income_destination: type === 'income' ? incomeDest : null,
    };
    try {
      if (isEdit) {
        await txMut.update.mutateAsync({ id: editing!.id, ...input });
      } else if (type === 'income') {
        // logIncome writes the transaction AND applies the destination as one
        // operation, so a failure can't leave the money recorded but unassigned.
        const goal = (goals.data ?? []).find((g) => g.id === destGoalId);
        const attempt = JSON.stringify({ input, goal: goal?.id ?? null });
        firstIncomeAttempt.current ??= attempt;
        const { duplicate } = await txMut.logIncome.mutateAsync({ id: draftId, input, goal, memberId });
        // The first try landed after all (only its reply was lost). If the
        // form was changed since, those changes weren't saved: say so instead
        // of closing as though they were.
        if (duplicate && attempt !== firstIncomeAttempt.current) {
          showToast(
            "This income was already saved on your first try, as it was then. To change it, tap it in this week's spending.",
            'info'
          );
        }
      } else {
        await txMut.create.mutateAsync({ ...input, id: draftId });
      }
      haptic.success();
      goBack();
    } catch {
      // The toast is raised by the global mutation handler; keep the form.
    }
  }

  function askDelete() {
    if (!editing) return;
    setConfirm({
      title: 'Delete this entry?',
      message: `This removes "${editing.label}" (${fmt(editing.amount)}) from your log.`,
      onConfirm: async () => {
        try {
          await txMut.remove.mutateAsync(editing.id);
          goBack();
        } catch {
          // Stay put with the entry intact rather than implying it's gone.
        }
      },
    });
  }

  return (
    <ThemedView style={styles.fill}>
      <SafeAreaView style={styles.fill}>
        <View style={styles.header}>
          <ThemedText type="title">{isEdit ? 'Edit expense' : 'Add expense'}</ThemedText>
          <Pressable accessibilityLabel="Close" onPress={goBack} style={styles.close}>
            <X size={22} color={Palette.ink} />
          </Pressable>
        </View>

        {/* The form scrolls; Save stays pinned above the keyboard. At the end
            of a long scrolling form it was off screen whenever the keyboard
            was up. */}
        <KeyboardAvoidingView
          style={styles.fill}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          showsVerticalScrollIndicator={false}>
          <Segmented
            value={type}
            onChange={(v) => setType(v as TxType)}
            options={[
              { value: 'expense', label: 'Expense' },
              { value: 'income', label: 'Income' },
            ]}
          />

          <View style={styles.gap} />
          <MoneyInput value={amount} onChangeText={setAmount} size={34} autoFocus={!isEdit} />

          <View style={styles.labelWrap}>
            <TextField
              placeholder={type === 'income' ? "What's it from? (refund…)" : 'Where? (Walmart, QuikTrip…)'}
              value={label}
              onChangeText={(t) => {
                setLabel(t);
                setShowSug(true);
              }}
              onFocus={() => setShowSug(true)}
              // Autocorrect rewrites business names (QuikTrip) when the field
              // loses focus. The suggestions below do that job instead.
              autoCorrect={false}
              spellCheck={false}
            />
            {/* In the page flow, not floating over it: a list that hangs
                outside its parent doesn't reliably receive taps on the whole
                row. */}
            {showSug && suggestions.length > 0 && (
              <Card style={styles.sugBox}>
                {suggestions.map((m) => (
                  <Pressable
                    key={m.label}
                    accessibilityRole="button"
                    accessibilityLabel={`Use ${m.label}, ${fmt(m.amount)}`}
                    // Highlights under the finger, so it's clear which row
                    // the tap landed on.
                    style={({ pressed }) => [styles.sugRow, pressed && styles.sugRowPressed]}
                    onPress={() => {
                      setLabel(m.label);
                      if (!category) setCategory(m.category);
                      if (!amount) setAmount(String(m.amount));
                      setShowSug(false);
                    }}>
                    <View style={styles.sugLabel}>
                      <CategoryGlyph
                        txId={txCategoryById(m.category).id}
                        emoji={txCategoryById(m.category).emoji}
                        size={20}
                      />
                      <ThemedText type="body" numberOfLines={1} style={styles.sugLabelText}>
                        {m.label}
                      </ThemedText>
                    </View>
                    <ThemedText type="small" themeColor="textSecondary">
                      {fmt(m.amount)}
                    </ThemedText>
                  </Pressable>
                ))}
              </Card>
            )}
          </View>

          <FieldLabel>Category</FieldLabel>
          <View style={styles.grid}>
            {TX_CATEGORIES.map((c) => {
              const on = category === c.id;
              return (
                <PressableScale
                  key={c.id}
                  scaleTo={0.94}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  accessibilityLabel={c.name}
                  onPress={() => {
                    if (!on) haptic.select();
                    setCategory(c.id);
                  }}
                  style={[styles.catTile, on && styles.catTileOn]}>
                  <CategoryGlyph txId={c.id} emoji={c.emoji} />
                  <ThemedText type="small" themeColor={on ? 'text' : 'textSecondary'} style={styles.catLabel}>
                    {c.name}
                  </ThemedText>
                </PressableScale>
              );
            })}
          </View>

          {/* Income has to be given a job. Money arriving and money left over
              are the same question, and the rollover prompt already asks it
              well, so these options mirror it. */}
          {type === 'income' && (
            <>
              <FieldLabel>Where should this go?</FieldLabel>
              {destinations.map((d) => {
                const on = incomeDest === d.value;
                return (
                  <PressableScale scaleTo={0.98}
                    key={d.value}
                    accessibilityRole="button"
                    accessibilityState={{ selected: on }}
                    accessibilityLabel={`${d.label}. ${d.sub}`}
                    onPress={() => setIncomeDest(d.value)}
                    style={[styles.destRow, on && styles.destRowOn]}>
                    <ThemedText type="bodyBold">{d.label}</ThemedText>
                    <ThemedText type="small" themeColor="textSecondary" style={styles.destSub}>
                      {d.sub}
                    </ThemedText>
                  </PressableScale>
                );
              })}
              {incomeDest === 'goal' && (
                <>
                  <FieldLabel>Which goal?</FieldLabel>
                  {(goals.data ?? []).map((g) => {
                    const on = destGoalId === g.id;
                    return (
                      <PressableScale scaleTo={0.98}
                        key={g.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected: on }}
                        accessibilityLabel={`${g.name}, ${fmt(g.saved_amount)} of ${fmt(g.target_amount)} saved`}
                        onPress={() => setDestGoalId(g.id)}
                        style={[styles.destRow, on && styles.destRowOn]}>
                        <ThemedText type="bodyBold">{g.name}</ThemedText>
                        <ThemedText type="small" themeColor="textSecondary" style={styles.destSub}>
                          {fmt(g.saved_amount)} of {fmt(g.target_amount)} saved
                        </ThemedText>
                      </PressableScale>
                    );
                  })}
                </>
              )}
            </>
          )}

          {spendSource && (
            <View
              style={[
                styles.envHint,
                spendSource.tone === 'planned' && styles.envHintPlanned,
                spendSource.tone === 'over' && styles.envHintOver,
              ]}>
              <ThemedText type="bodyBold" style={styles[`${spendSource.tone}Text`]}>
                {spendSource.title}
              </ThemedText>
              <ThemedText type="small" style={styles[`${spendSource.tone}Sub`]}>
                {spendSource.detail}
              </ThemedText>
            </View>
          )}

          {(members.data ?? []).length > 0 && (
            <>
              <FieldLabel>Who?</FieldLabel>
              <Segmented
                value={memberId ?? members.data![0].id}
                onChange={setMemberId}
                options={(members.data ?? []).map((m) => ({
                  value: m.id,
                  label: m.account_id === session?.user.id ? `${m.name} (me)` : m.name,
                }))}
              />
            </>
          )}

          <FieldLabel>Which day?</FieldLabel>
          <View style={styles.dayRow}>
            {weekDays.map((d) => {
              const on = day === d.date;
              return (
                <PressableScale
                  key={d.date}
                  scaleTo={0.92}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  accessibilityLabel={dayHeading(d.date)}
                  onPress={() => {
                    if (!on) haptic.select();
                    setDay(d.date);
                  }}
                  style={[styles.dayBtn, on && styles.dayBtnOn]}>
                  <ThemedText type="small" themeColor={on ? undefined : 'textSecondary'} style={on ? styles.dayOnText : undefined}>
                    {d.short}
                  </ThemedText>
                  <ThemedText type="label" style={on ? styles.dayOnText : undefined}>
                    {d.dayNum}
                  </ThemedText>
                </PressableScale>
              );
            })}
          </View>

          {type === 'expense' && funEnabled && (
            <Pressable
              accessibilityRole="switch"
              accessibilityState={{ checked: isFun }}
              accessibilityLabel="Pay from fun money"
              onPress={() => setIsFun(!isFun)}
              style={[styles.funRow, isFun && styles.funOn]}>
              <IconCelebrate width={23} height={23} color={Palette.ink} />
              <View style={styles.flex}>
                {/* Says what each position does. "Counts against the weekly
                    budget" described the OFF state but read like a description
                    of fun money itself, which sits outside the weekly budget. */}
                <ThemedText type="bodyBold">Pay from fun money</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  {isFun
                    ? "Comes out of this person's fun money, not this week's free to spend"
                    : "Off: comes out of this week's free to spend"}
                </ThemedText>
              </View>
              <Switch value={isFun} onValueChange={setIsFun} onColor={Palette.sand} />
            </Pressable>
          )}

          {/* Delete is a quiet text action at the end of the form, away from
              Save. It used to be a trash can right beside the Save button. */}
          {isEdit && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Delete this entry"
              onPress={askDelete}
              style={styles.deleteRow}>
              <Trash2 size={18} color={Palette.terracottaDeep} />
              <ThemedText type="bodyBold" style={{ color: Palette.terracottaDeep }}>
                Delete this entry
              </ThemedText>
            </Pressable>
          )}
        </ScrollView>
        <View style={styles.footer}>
          <Button
            // Says what's missing rather than sitting there a shade paler.
            title={
              !valid
                ? missing
                : isEdit
                  ? 'Save changes'
                  : `${type === 'income' ? 'Add income' : 'Add expense'} · ${fmt(amountNum)}`
            }
            disabled={!valid}
            // The screen waits for the write, so the button has to say it's
            // working or the tap reads as having done nothing.
            loading={txMut.create.isPending || txMut.update.isPending || txMut.logIncome.isPending}
            onPress={save}
          />
        </View>
        </KeyboardAvoidingView>
      </SafeAreaView>
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.four,
    paddingTop: Spacing.four,
    paddingBottom: Spacing.three,
  },
  close: {
    width: 40,
    height: 40,
    borderRadius: Radius.pill,
    backgroundColor: Palette.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  content: { paddingHorizontal: Spacing.four, paddingBottom: Spacing.six },
  gap: { height: Spacing.three },
  flex: { flex: 1 },
  labelWrap: { marginTop: Spacing.three },
  sugBox: { marginTop: Spacing.one, padding: 0, overflow: 'hidden' },
  sugRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: Spacing.three,
    paddingHorizontal: Spacing.three,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(61,64,91,0.1)',
  },
  sugRowPressed: { backgroundColor: 'rgba(61,64,91,0.08)' },
  sugLabel: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flex: 1 },
  sugLabelText: { flexShrink: 1 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  // Tinted to the pot the money leaves: sage for free, sand for a planned
  // category, terracotta once it spills past one.
  destRow: {
    backgroundColor: Palette.card,
    borderRadius: Radius.large,
    padding: Spacing.three,
    marginBottom: Spacing.two,
    borderWidth: 2,
    borderColor: 'transparent',
  },
  destRowOn: { borderColor: Palette.sageDeep },
  destSub: { lineHeight: 22, marginTop: 2 },
  envHint: {
    marginTop: Spacing.two,
    gap: 2,
    backgroundColor: 'rgba(129,178,154,0.14)',
    borderRadius: Radius.medium,
    paddingVertical: Spacing.two + 2,
    paddingHorizontal: Spacing.three,
  },
  envHintPlanned: { backgroundColor: 'rgba(242,204,143,0.28)' },
  envHintOver: { backgroundColor: 'rgba(224,122,95,0.14)' },
  freeText: { color: Palette.sageDeep },
  freeSub: { color: 'rgba(94,143,119,0.9)' },
  plannedText: { color: Palette.sandDeep },
  plannedSub: { color: 'rgba(201,151,74,0.95)' },
  overText: { color: Palette.terracottaDeep },
  overSub: { color: 'rgba(194,90,64,0.9)' },
  catTile: {
    width: '31.5%',
    alignItems: 'center',
    gap: Spacing.one,
    backgroundColor: Palette.card,
    borderRadius: Radius.medium,
    borderWidth: 2,
    borderColor: 'transparent',
    paddingVertical: Spacing.two + 2,
  },
  catTileOn: { borderColor: Palette.sage },
  catLabel: { textAlign: 'center' },
  dayRow: { flexDirection: 'row', gap: Spacing.one },
  dayBtn: {
    flex: 1,
    alignItems: 'center',
    gap: 2,
    backgroundColor: Palette.card,
    borderRadius: Radius.medium,
    paddingVertical: Spacing.two,
  },
  dayBtnOn: { backgroundColor: Palette.ink },
  dayOnText: { color: Palette.card },
  funRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    backgroundColor: Palette.card,
    borderRadius: Radius.large,
    padding: Spacing.three,
    marginTop: Spacing.four,
  },
  funOn: { backgroundColor: 'rgba(242,204,143,0.25)' },
  footer: {
    paddingHorizontal: Spacing.four,
    paddingTop: Spacing.two,
    paddingBottom: Spacing.three,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(61,64,91,0.14)',
  },
  deleteRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.two,
    marginTop: Spacing.five,
    paddingVertical: Spacing.two,
  },
});
