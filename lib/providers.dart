import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'data/db.dart';
import 'platform/features.dart';
import 'data/budget_repo.dart';
import 'data/home_repo.dart';
import 'data/card_repo.dart';
import 'domain/card.dart';
import 'data/insights_repo.dart';
import 'data/invest_repo.dart';
import 'data/repo.dart';
import 'domain/budget.dart';
import 'domain/dates.dart';
import 'sync/sync_service.dart';
import 'domain/grade.dart';
import 'l10n/l10n.dart';

/// Online Mode's sync, started once for the whole app (not only when
/// Settings is opened). It does nothing in Offline Mode.
final syncServiceProvider = Provider<SyncService>((ref) {
  final s = SyncService(ref.watch(repoProvider));
  s.start();
  ref.onDispose(s.dispose);
  return s;
});

/// Overridden in main() with the real repository (and in tests).
final repoProvider = Provider<Repo>(
  (ref) => throw UnimplementedError('repoProvider not overridden'),
);

/// Bumps every time any table changes; providers watch it to refresh.
final changesProvider = StreamProvider<int>((ref) async* {
  final repo = ref.watch(repoProvider);
  var i = 0;
  yield i;
  await for (final _ in repo.changes) {
    yield ++i;
  }
});

T _tick<T>(Ref ref, T Function() f) {
  ref.watch(changesProvider);
  return f();
}

class AppSettings {
  final bool onboarded;
  final bool profilePending;
  final String accountMode; // combined | split
  final String dataMode; // offline | online
  final bool smsEnabled;
  final String language; // en | hi | ta
  final String currency; // ISO code, INR by default

  /// This build and the cloud switch both allow reading bank messages.
  final bool smsAllowed;
  final bool reminderEnabled;
  final String reminderTime; // HH:mm
  final String themeMode; // system | light | dark
  final bool appLock;

  /// Blanks the app in recent apps and blocks screenshots (on by default).
  final bool hidePreview;
  final bool smsLearnDigits;
  final String? lastScanInfo;

  /// Seconds in the background before App lock asks again (0 = every time).
  final int lockAfterSeconds;
  final String? lastSyncAt;
  final String? lastSyncError;
  const AppSettings({
    this.onboarded = false,
    this.profilePending = false,
    this.accountMode = 'combined',
    this.dataMode = 'offline',
    this.smsEnabled = false,
    this.language = 'en',
    this.currency = 'INR',
    this.smsAllowed = false,
    this.reminderEnabled = false,
    this.reminderTime = '08:00',
    this.themeMode = 'system',
    this.appLock = false,
    this.hidePreview = true,
    this.smsLearnDigits = false,
    this.lastScanInfo,
    this.lockAfterSeconds = 300,
    this.lastSyncAt,
    this.lastSyncError,
  });
  bool get split => accountMode == 'split';
  bool get online => dataMode == 'online';
}

final settingsProvider = FutureProvider.autoDispose<AppSettings>((ref) async {
  ref.watch(changesProvider);
  final r = ref.watch(repoProvider);
  Future<String?> g(String k) => r.getSetting(k);
  final err = await g('lastSyncError');
  return AppSettings(
    onboarded: await g('onboarded') == '1',
    profilePending: await g('profilePending') == '1',
    accountMode: await g('accountMode') ?? 'combined',
    dataMode: await g('dataMode') ?? 'offline',
    smsEnabled: await g('smsEnabled') == '1',
    language: await g('language') ?? 'en',
    currency: await g('currency') ?? 'INR',
    smsAllowed:
        (await g('currency') ?? 'INR') == 'INR' &&
        Features.smsReading(remoteFlag: await g('flag_sms') != '0'),
    smsLearnDigits: await g('smsLearnDigits') == '1',
    lastScanInfo: await g('lastScanInfo'),
    lockAfterSeconds: int.tryParse(await g('lockAfterSeconds') ?? '') ?? 300,
    reminderEnabled: await g('reminderEnabled') == '1',
    reminderTime: await g('reminderTime') ?? '08:00',
    themeMode: await g('themeMode') ?? 'system',
    appLock: await g('appLock') == '1',
    hidePreview: await g('hidePreview') != '0',
    lastSyncAt: await g('lastSyncAt'),
    lastSyncError: (err == null || err.isEmpty) ? null : err,
  );
});

enum PeriodPreset {
  thisMonth,
  lastMonth,
  last7,
  last30,
  last90,
  quarter,
  year,
  custom,
}

class PeriodSel {
  final PeriodPreset preset;
  final DateRange? custom;
  const PeriodSel(this.preset, [this.custom]);

  DateRange resolve([DateTime? now]) => switch (preset) {
    PeriodPreset.thisMonth => DateRange.thisMonth(now),
    PeriodPreset.lastMonth => DateRange.lastMonth(now),
    PeriodPreset.last7 => DateRange.lastDays(7, now),
    PeriodPreset.last30 => DateRange.lastDays(30, now),
    PeriodPreset.last90 => DateRange.lastDays(90, now),
    PeriodPreset.quarter => DateRange.thisQuarter(now),
    PeriodPreset.year => DateRange.thisYear(now),
    PeriodPreset.custom => custom ?? DateRange.thisMonth(now),
  };

  static String label(PeriodPreset p) => switch (p) {
    PeriodPreset.thisMonth => tr('This month'),
    PeriodPreset.lastMonth => tr('Last month'),
    PeriodPreset.last7 => tr('7 days'),
    PeriodPreset.last30 => tr('30 days'),
    PeriodPreset.last90 => tr('90 days'),
    PeriodPreset.quarter => tr('Quarter'),
    PeriodPreset.year => tr('Year'),
    PeriodPreset.custom => tr('Custom'),
  };
}

/// Defaults to the current calendar month on every cold start.
class PeriodNotifier extends Notifier<PeriodSel> {
  @override
  PeriodSel build() => const PeriodSel(PeriodPreset.thisMonth);
  void select(PeriodPreset p) => state = PeriodSel(p);
  void custom(DateRange r) => state = PeriodSel(PeriodPreset.custom, r);
}

final periodProvider = NotifierProvider<PeriodNotifier, PeriodSel>(
  PeriodNotifier.new,
);

final dashboardProvider = FutureProvider.autoDispose<DashboardData>((
  ref,
) async {
  ref.watch(changesProvider);
  final sel = ref.watch(periodProvider);
  return ref
      .watch(repoProvider)
      .dashboard(sel.resolve(ref.watch(repoProvider).now()));
});

final accountsProvider = FutureProvider.autoDispose<List<Account>>((ref) {
  return _tick(ref, () => ref.watch(repoProvider).accounts());
});

final cardsProvider = FutureProvider.autoDispose<List<Account>>((ref) {
  return _tick(ref, () => ref.watch(repoProvider).cards());
});

final cardStatusesProvider = FutureProvider.autoDispose<List<CardStatus>>((
  ref,
) {
  return _tick(ref, () => ref.watch(repoProvider).cardStatuses());
});

/// "After paying your card bills..." line for Home (null when not needed).
final cardWarningProvider =
    FutureProvider.autoDispose<({int due, int left, int after})?>((ref) {
      return _tick(ref, () => ref.watch(repoProvider).cardWarning());
    });

final cardBudgetModeProvider = FutureProvider.autoDispose<String>((ref) {
  return _tick(ref, () => ref.watch(repoProvider).cardBudgetMode());
});

final cardActivityProvider = FutureProvider.autoDispose
    .family<List<Transaction>, String>((ref, id) {
      return _tick(ref, () => ref.watch(repoProvider).cardActivity(id));
    });

final balancesProvider = FutureProvider.autoDispose<Map<String, int>>((ref) {
  return _tick(ref, () => ref.watch(repoProvider).balances());
});

final categoriesProvider = FutureProvider.autoDispose<List<Category>>((ref) {
  return _tick(ref, () => ref.watch(repoProvider).categories());
});

final debtSummariesProvider = FutureProvider.autoDispose
    .family<List<DebtSummary>, String>((ref, direction) {
      return _tick(
        ref,
        () => ref.watch(repoProvider).debtSummaries(direction: direction),
      );
    });

final pendingSmsProvider = FutureProvider.autoDispose<List<SmsInboxData>>((
  ref,
) {
  return _tick(ref, () => ref.watch(repoProvider).pendingSms());
});

/// Like [changesProvider] but settles first: a burst of writes (an SMS scan,
/// a sync) triggers one refresh of the heavy cards instead of dozens.
final slowChangesProvider = StreamProvider<int>((ref) {
  final repo = ref.watch(repoProvider);
  final out = StreamController<int>();
  Timer? timer;
  var i = 0;
  out.add(0);
  final sub = repo.changes.listen((_) {
    timer?.cancel();
    timer = Timer(const Duration(milliseconds: 1200), () {
      if (!out.isClosed) out.add(++i);
    });
  });
  ref.onDispose(() {
    timer?.cancel();
    sub.cancel();
    out.close();
  });
  return out.stream;
});

T _tickSlow<T>(Ref ref, T Function() f) {
  ref.watch(slowChangesProvider);
  return f();
}

final insightsProvider = FutureProvider.autoDispose<InsightsData>((ref) {
  return _tickSlow(ref, () => ref.watch(repoProvider).insights());
});

final monthStatsProvider = FutureProvider.autoDispose<MonthStats>((ref) {
  final now = ref.watch(repoProvider).today;
  return _tickSlow(
    ref,
    () => ref.watch(repoProvider).monthStats(now.year, now.month),
  );
});

/// Months whose banner was dismissed this session (the choice is also saved).
class DismissedBanners extends Notifier<Set<String>> {
  @override
  Set<String> build() => {};
  void add(String month) => state = {...state, month};
}

final dismissedBannersProvider =
    NotifierProvider<DismissedBanners, Set<String>>(DismissedBanners.new);

/// Checked once (and when invalidated on app resume or dismiss), never on
/// every data change: it looks back over a year of months.
final bannerTitleProvider = FutureProvider<MonthTitle?>((ref) {
  return ref.watch(repoProvider).bannerTitle();
});

final titleHistoryProvider = FutureProvider.autoDispose<List<MonthTitle>>((
  ref,
) async {
  final r = ref.watch(repoProvider);
  await r.ensureMonthTitles();
  return r.titleHistory();
});

/// The Money Health for this month so far, with last month's for the trend.
final plusScoreProvider =
    FutureProvider.autoDispose<
      ({MonthStats stats, MoneyGrade grade, int? prevScore, String? prevMonth})
    >((ref) {
      final r = ref.watch(repoProvider);
      ref.watch(slowChangesProvider);
      return () async {
        final now = r.today;
        final s = await r.monthStats(now.year, now.month);
        final pm = Dates.addMonths(Dates.day(now.year, now.month, 1), -1);
        final p = await r.monthStats(pm.year, pm.month);
        final has = p.txnCount > 0 || p.spending > 0 || p.income > 0;
        return (
          stats: s,
          grade: computeGrade(s),
          prevScore: has ? computeGrade(p).score : null,
          prevMonth: has ? monthKey(pm.year, pm.month) : null,
        );
      }();
    });

final scoreHistoryProvider =
    FutureProvider.autoDispose<List<({String month, int score})>>(
      (ref) => ref.watch(repoProvider).scoreHistory(),
    );

final liveTitleProvider =
    FutureProvider.autoDispose<({TitleId id, TitleId? previous, bool settled})>(
      (ref) {
        ref.watch(slowChangesProvider);
        return ref.watch(repoProvider).liveTitle();
      },
    );

final budgetStatusProvider = FutureProvider.autoDispose<BudgetStatus?>((ref) {
  final now = ref.watch(repoProvider).today;
  // cheap (a few queries), and the user is watching it change: no debounce
  return _tick(
    ref,
    () => ref.watch(repoProvider).budgetStatus(now.year, now.month),
  );
});

/// Whether home sharing is set up; the Mine/Home choices appear only then.
final homeOnProvider = FutureProvider.autoDispose<bool>((ref) {
  final repo = ref.watch(repoProvider);
  return _tick(ref, () async => await repo.homeMember() != null);
});

/// Null when home sharing is off. This month, for the summary card.
final homeMonthProvider = FutureProvider.autoDispose<HomeSummary?>((ref) {
  final repo = ref.watch(repoProvider);
  return _tick(ref, () => repo.homeSummary(DateRange.thisMonth(repo.now())));
});

/// The period chosen on the dashboard, for the home category chart.
final homePeriodProvider = FutureProvider.autoDispose<HomeSummary?>((ref) {
  final repo = ref.watch(repoProvider);
  final range = ref.watch(periodProvider).resolve(repo.now());
  return _tick(ref, () => repo.homeSummary(range));
});

final budgetDailyProvider = FutureProvider.autoDispose<List<int>>((ref) {
  final now = ref.watch(repoProvider).today;
  return _tick(
    ref,
    () => ref.watch(repoProvider).budgetDaily(now.year, now.month),
  );
});

final budgetYearProvider = FutureProvider.autoDispose<List<BudgetYearMonth>>((
  ref,
) {
  final now = ref.watch(repoProvider).today;
  return _tick(ref, () => ref.watch(repoProvider).budgetYear(now.year));
});

final budgetHistoryProvider = FutureProvider.autoDispose<List<BudgetMonth>>((
  ref,
) {
  return _tick(ref, () => ref.watch(repoProvider).budgetHistory());
});

final roastModeProvider = FutureProvider.autoDispose<bool>((ref) {
  return _tick(ref, () => ref.watch(repoProvider).roastMode);
});

final investSummariesProvider = FutureProvider.autoDispose<List<InvestSummary>>(
  (ref) {
    return _tick(ref, () => ref.watch(repoProvider).investSummaries());
  },
);

class TxnQuery {
  final TxnFilter filter;
  const TxnQuery(this.filter);
}

class TxnFilterNotifier extends Notifier<TxnFilter> {
  @override
  TxnFilter build() => const TxnFilter();
  void set(TxnFilter f) => state = f;
}

final txnFilterProvider = NotifierProvider<TxnFilterNotifier, TxnFilter>(
  TxnFilterNotifier.new,
);

final transactionsProvider = FutureProvider.autoDispose<List<Transaction>>((
  ref,
) async {
  ref.watch(changesProvider);
  final f = ref.watch(txnFilterProvider);
  return ref.watch(repoProvider).searchTransactions(f, limit: 1000);
});

/// Expenses that are split with others, to label them in lists.
final splitExpensesProvider = FutureProvider.autoDispose<Set<String>>((ref) {
  return _tick(
    ref,
    () async => {
      for (final d in await ref.watch(repoProvider).debts())
        if (d.splitId != null) d.splitId!,
    },
  );
});

/// While sharing: my partner's shared spends, newest first (for Activity).
final partnerSpendsProvider =
    FutureProvider.autoDispose<
      ({List<HomeSpend> spends, Map<String, String> names})?
    >((ref) {
      final repo = ref.watch(repoProvider);
      return _tick(ref, () async {
        final h = await repo.homeSummary(DateRange(DateTime(2000), repo.now()));
        if (h == null) return null;
        final theirs = h.spends.where((s) => s.paidBy != h.me).toList()
          ..sort((a, b) => b.date.compareTo(a.date));
        return (spends: theirs, names: h.names);
      });
    });
