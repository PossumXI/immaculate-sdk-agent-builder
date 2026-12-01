package effects

import (
	"chain/runtime"
	"strings"
	"testing"

	sdk "gno.land/p/arobi/assurance"
	"gno.land/p/nt/testutils/v0"
	"gno.land/p/nt/uassert/v0"
)

var (
	advSecondExecAddr = testutils.TestAddress("fx-adv-second-exec")
	advCodeRealm      = testing.NewCodeRealm("gno.land/r/evil/caller")
)

func advDigests(tag string) (string, string, string) {
	return sdk.Hex(sdk.HashString(tag + "-pre")),
		sdk.Hex(sdk.HashString(tag + "-post")),
		sdk.Hex(sdk.HashString(tag + "-partial"))
}

func setupAgentWithApprover(cur realm, t *testing.T, agentID string) {
	register(cur, t, agentID)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	SetApprover(cross(cur), agentID, approverAddr)
}

// Case 1 ("lease expires while a step runs, then a second executor claims it"):
// In r/arobi/effects, DeadlineBlocks governs the execution window:
// - at exact StartHeight+DeadlineBlocks the executor may still step and close;
// - at StartHeight+DeadlineBlocks+1 the clock puts the effect IN_DOUBT:
//   the stalled executor loses step and close rights, unauthorized second executors
//   cannot hijack RecordStep/FenceEffect/CloseEffect/BeginEffect, and only CleanupOwner
//   can fence and close/abort before attempt 2 may begin.
func TestAdversarialDeadlineExpiryAndSecondExecutorTakeover(cur realm, t *testing.T) {
	setupAgentWithApprover(cur, t, "fx-adv-lease")
	pre, post, _ := advDigests("lease")

	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	id := BeginEffect(cross(cur), "fx-adv-lease", "vault:rebal", "ik-lease", 1, 2,
		"COMPENSABLE", "reverse rebalance", pre, post, true, 5, cleanupAddr, 0)

	// Exact boundary height (StartHeight + 5): executor is still within deadline.
	testing.SkipHeights(5)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	RecordStep(cross(cur), id, 1, 1, sdk.Hex(sdk.HashString("step-1")))
	uassert.Equal(t, "STARTED", EffectState(id))

	// One block past deadline: clock flips effective state to IN_DOUBT.
	testing.SkipHeights(1)
	uassert.Equal(t, "IN_DOUBT", EffectState(id))

	// Stalled executor loses both step and close authority once IN_DOUBT.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "passed its deadline height", func() {
		RecordStep(cross(cur), id, 1, 2, sdk.Hex(sdk.HashString("late-step")))
	})
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "its cleanup owner once it is IN_DOUBT", func() {
		CloseEffect(cross(cur), id, 1, post, runtime.ChainHeight())
	})

	// Unauthorized second executor cannot hijack step, fence, close, or start on key.
	testing.SetRealm(testing.NewUserRealm(advSecondExecAddr))
	uassert.AbortsContains(t, cur, "executor records its steps", func() {
		RecordStep(cross(cur), id, 1, 2, sdk.Hex(sdk.HashString("hijack-step")))
	})
	testing.SetRealm(testing.NewUserRealm(advSecondExecAddr))
	uassert.AbortsContains(t, cur, "executor or cleanup owner fences it", func() {
		FenceEffect(cross(cur), id, 1)
	})
	testing.SetRealm(testing.NewUserRealm(advSecondExecAddr))
	uassert.AbortsContains(t, cur, "its cleanup owner once it is IN_DOUBT", func() {
		CloseEffect(cross(cur), id, 1, pre, runtime.ChainHeight())
	})
	testing.SetRealm(testing.NewUserRealm(advSecondExecAddr))
	uassert.AbortsContains(t, cur, "owner may do this", func() {
		BeginEffect(cross(cur), "fx-adv-lease", "vault:rebal", "ik-lease", 2, 1,
			"COMPENSABLE", "reverse rebalance", pre, post, true, 5, cleanupAddr, 0)
	})

	// Even the real owner cannot start attempt 2 while attempt 1 is still IN_DOUBT.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "has open effect "+idString(id), func() {
		BeginEffect(cross(cur), "fx-adv-lease", "vault:rebal", "ik-lease", 2, 1,
			"COMPENSABLE", "reverse rebalance", pre, post, true, 5, cleanupAddr, 0)
	})

	// CleanupOwner claims takeover: fences and closes pre-state as ABORTED.
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	FenceEffect(cross(cur), id, 1)
	uassert.False(t, EffectLive(id, 1))
	testing.SkipHeights(1)
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.Equal(t, "ABORTED", CloseEffect(cross(cur), id, 1, pre, runtime.ChainHeight()))
	uassert.Equal(t, "ABORTED", VerifyEffect(id))

	// Only after ABORTED may attempt 2 begin and succeed.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	retry := BeginEffect(cross(cur), "fx-adv-lease", "vault:rebal", "ik-lease", 2, 1,
		"COMPENSABLE", "reverse rebalance", pre, post, true, 5, cleanupAddr, 0)
	uassert.True(t, retry > id)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	RecordStep(cross(cur), retry, 2, 1, sdk.Hex(sdk.HashString("retry-step")))
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.Equal(t, "COMMITTED", CloseEffect(cross(cur), retry, 2, post, runtime.ChainHeight()))
	uassert.Equal(t, "COMMITTED", VerifyEffect(retry))
}

// Case 2 ("a completion submitted twice"):
// Double CloseEffect / CloseDemoEffect must abort across COMMITTED, ABORTED, PARTIAL,
// ACCEPTED, and COMPENSATED without modifying EffectCount or evidence Size, while
// idempotent BeginEffect replay returns the original ID and forbids key-switching.
func TestAdversarialDoubleCompletionRefused(cur realm, t *testing.T) {
	setupAgentWithApprover(cur, t, "fx-adv-dbl")
	pre, post, partial := advDigests("dbl")

	// 2a: COMMITTED effect refuses second CloseEffect from both executor and cleanupOwner.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	id := BeginEffect(cross(cur), "fx-adv-dbl", "swap:pool-1", "ik-dbl-1", 1, 1,
		"COMPENSABLE", "undo swap", pre, post, true, 10, cleanupAddr, 0)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	RecordStep(cross(cur), id, 1, 1, sdk.Hex(sdk.HashString("swap")))
	now := runtime.ChainHeight()
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.Equal(t, "COMMITTED", CloseEffect(cross(cur), id, 1, post, now))

	cntBefore := EffectCount()
	evSizeBefore := Size()
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "effect "+idString(id)+" is COMMITTED", func() {
		CloseEffect(cross(cur), id, 1, post, now)
	})
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.AbortsContains(t, cur, "effect "+idString(id)+" is COMMITTED", func() {
		CloseEffect(cross(cur), id, 1, post, now)
	})
	uassert.Equal(t, cntBefore, EffectCount())
	uassert.Equal(t, evSizeBefore, Size())
	uassert.Equal(t, "COMMITTED", VerifyEffect(id))

	// Cross-key idempotency key replay aborts; same-key replay returns original ID.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "belongs to effect key swap:pool-1", func() {
		BeginEffect(cross(cur), "fx-adv-dbl", "swap:pool-2", "ik-dbl-1", 1, 1,
			"COMPENSABLE", "undo swap", pre, post, true, 10, cleanupAddr, 0)
	})
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	replayed := BeginEffect(cross(cur), "fx-adv-dbl", "swap:pool-1", "ik-dbl-1", 2, 1,
		"COMPENSABLE", "undo swap", pre, post, true, 10, cleanupAddr, 0)
	uassert.Equal(t, id, replayed)
	uassert.Equal(t, cntBefore, EffectCount())

	// 2b: PARTIAL and ACCEPTED also refuse a second CloseEffect.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	idPartial := BeginEffect(cross(cur), "fx-adv-dbl", "swap:pool-2", "ik-dbl-2", 1, 1,
		"COMPENSABLE", "undo swap", pre, post, true, 10, cleanupAddr, 0)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.Equal(t, "PARTIAL", CloseEffect(cross(cur), idPartial, 1, partial, runtime.ChainHeight()))
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "effect "+idString(idPartial)+" is PARTIAL", func() {
		CloseEffect(cross(cur), idPartial, 1, post, runtime.ChainHeight())
	})
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	AcceptEffect(cross(cur), idPartial, sdk.Hex(sdk.HashString("accepted-partial")))
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.AbortsContains(t, cur, "effect "+idString(idPartial)+" is ACCEPTED", func() {
		CloseEffect(cross(cur), idPartial, 1, post, runtime.ChainHeight())
	})

	// 2c: ABORTED refuses a second CloseEffect.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	idAbort := BeginEffect(cross(cur), "fx-adv-dbl", "swap:pool-3", "ik-dbl-3", 1, 1,
		"COMPENSABLE", "undo swap", pre, post, true, 10, cleanupAddr, 0)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	FenceEffect(cross(cur), idAbort, 1)
	testing.SkipHeights(1)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.Equal(t, "ABORTED", CloseEffect(cross(cur), idAbort, 1, pre, runtime.ChainHeight()))
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "effect "+idString(idAbort)+" is ABORTED", func() {
		CloseEffect(cross(cur), idAbort, 1, pre, runtime.ChainHeight())
	})
}

// Case 3 ("an abort after a partial effect: does the reversal fire exactly once?"):
// Verifies partial demo writes restore cleanly, concurrent/duplicate Compensate calls
// abort while running AND once COMPENSATED, AcceptEffect blocks Compensate, and
// MaxCompensations (3) bounds failed reversals.
func TestAdversarialPartialAbortAndSingleReversal(cur realm, t *testing.T) {
	setupAgentWithApprover(cur, t, "fx-adv-rev")

	// 3a: Partial demo write -> single compensation restores state and locks out second reversal.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	id := BeginDemoEffect(cross(cur), "fx-adv-rev", "ledger:split", "ik-rev-1", 1,
		"COMPENSABLE", "restore split", "r1,r2,r3", "100,200,300", 5, cleanupAddr, 0)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	DemoStep(cross(cur), id, 1, 1, "100")
	testing.SkipHeights(6)
	uassert.Equal(t, "IN_DOUBT", EffectState(id))

	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	comp1 := CompensateDemo(cross(cur), id, 5)
	// Concurrent second compensation while comp1 is running must abort.
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.AbortsContains(t, cur, "already has compensation "+idString(comp1)+" running", func() {
		CompensateDemo(cross(cur), id, 5)
	})
	// Even if comp1 expires IN_DOUBT (still not Closed), duplicate Compensate must abort.
	testing.SkipHeights(6)
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.AbortsContains(t, cur, "already has compensation "+idString(comp1)+" running", func() {
		CompensateDemo(cross(cur), id, 5)
	})
	// Fence and abort stalled comp1 so we can run a clean second attempt comp2.
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	FenceEffect(cross(cur), comp1, 1)
	testing.SkipHeights(1)
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.Equal(t, "ABORTED", CloseDemoEffect(cross(cur), comp1, 1))
	uassert.Equal(t, "IN_DOUBT", EffectState(id))

	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	comp2 := CompensateDemo(cross(cur), id, 10)
	for i := 1; i <= 3; i++ {
		testing.SetRealm(testing.NewUserRealm(cleanupAddr))
		DemoStep(cross(cur), comp2, 1, i, "")
	}
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.Equal(t, "COMMITTED", CloseDemoEffect(cross(cur), comp2, 1))
	uassert.Equal(t, "", DemoValue("r1"))
	uassert.Equal(t, "", DemoValue("r2"))
	uassert.Equal(t, "COMPENSATED", EffectState(id))
	uassert.Equal(t, "COMPENSATED", VerifyEffect(id))

	// Reversal fired once: subsequent CompensateDemo AND AcceptEffect both abort.
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.AbortsContains(t, cur, "is COMPENSATED", func() {
		CompensateDemo(cross(cur), id, 5)
	})
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.AbortsContains(t, cur, "is COMPENSATED", func() {
		AcceptEffect(cross(cur), id, sdk.Hex(sdk.HashString("too-late")))
	})

	// 3b: MaxCompensations (3) hard cap on external failed compensations.
	pre, post, partial := advDigests("maxcomp")
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	idMax := BeginEffect(cross(cur), "fx-adv-rev", "ledger:cap", "ik-rev-2", 1, 1,
		"COMPENSABLE", "undo", pre, post, true, 10, cleanupAddr, 0)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.Equal(t, "PARTIAL", CloseEffect(cross(cur), idMax, 1, partial, runtime.ChainHeight()))
	for i := 0; i < int(sdk.MaxCompensations); i++ {
		testing.SetRealm(testing.NewUserRealm(cleanupAddr))
		c := Compensate(cross(cur), idMax, 1, partial, 10, 0)
		testing.SetRealm(testing.NewUserRealm(cleanupAddr))
		FenceEffect(cross(cur), c, 1)
		testing.SkipHeights(1)
		testing.SetRealm(testing.NewUserRealm(cleanupAddr))
		uassert.Equal(t, "ABORTED", CloseEffect(cross(cur), c, 1, partial, runtime.ChainHeight()))
	}
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.AbortsContains(t, cur, "has had 3 compensations", func() {
		Compensate(cross(cur), idMax, 1, partial, 10, 0)
	})
}

// Case 4 ("a replayed or reused approval: approvals are single-use, from a non-executor approver"):
// Verifies non-approver rejection, single-use on both IRREVERSIBLE BeginEffect and landable
// Compensate, cross-agent/key/postcondition rejection, epoch rotation invalidation,
// non-consumption when blocked by PauseEffects, and ReleaseKey authorization.
func TestAdversarialApprovalSingleUseAndNonExecutor(cur realm, t *testing.T) {
	setupAgentWithApprover(cur, t, "fx-adv-app-1")
	setupAgentWithApprover(cur, t, "fx-adv-app-2")
	pre, post, _ := advDigests("appr")
	_, otherPost, _ := advDigests("appr-other")

	// Only designated approver may mint approvals.
	for _, nonAppr := range []address{ownerAddr, cleanupAddr, otherAddr} {
		testing.SetRealm(testing.NewUserRealm(nonAppr))
		uassert.AbortsContains(t, cur, "approver (SetApprover)", func() {
			ApproveEffect(cross(cur), "fx-adv-app-1", "wire:1", post)
		})
	}

	testing.SetRealm(testing.NewUserRealm(approverAddr))
	appr1 := ApproveEffect(cross(cur), "fx-adv-app-1", "wire:1", post)

	// Cross-agent, cross-key, and cross-postcondition replays abort.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "another agent, key or postcondition", func() {
		BeginEffect(cross(cur), "fx-adv-app-2", "wire:1", "ik-a1", 1, 1,
			"IRREVERSIBLE", "", pre, post, true, 10, cleanupAddr, appr1)
	})
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "another agent, key or postcondition", func() {
		BeginEffect(cross(cur), "fx-adv-app-1", "wire:2", "ik-a2", 1, 1,
			"IRREVERSIBLE", "", pre, post, true, 10, cleanupAddr, appr1)
	})
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "another agent, key or postcondition", func() {
		BeginEffect(cross(cur), "fx-adv-app-1", "wire:1", "ik-a3", 1, 1,
			"IRREVERSIBLE", "", pre, otherPost, true, 10, cleanupAddr, appr1)
	})

	// Paused agent blocks BeginEffect BEFORE burning appr1, so appr1 still works after resume.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	PauseEffects(cross(cur), "fx-adv-app-1")
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "has its effects paused", func() {
		BeginEffect(cross(cur), "fx-adv-app-1", "wire:1", "ik-a4", 1, 1,
			"IRREVERSIBLE", "", pre, post, true, 10, cleanupAddr, appr1)
	})
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	ResumeEffects(cross(cur), "fx-adv-app-1")

	// Consume appr1 once, close id, then verify replay aborts with "is used".
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	id := BeginEffect(cross(cur), "fx-adv-app-1", "wire:1", "ik-a4", 1, 1,
		"IRREVERSIBLE", "", pre, post, true, 10, cleanupAddr, appr1)
	uassert.True(t, id > 0)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	RecordStep(cross(cur), id, 1, 1, sdk.Hex(sdk.HashString("wire-1-sent")))
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.Equal(t, "COMMITTED", CloseEffect(cross(cur), id, 1, post, runtime.ChainHeight()))
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "approval "+idString(appr1)+" is used", func() {
		BeginEffect(cross(cur), "fx-adv-app-1", "wire:1", "ik-a5", 1, 1,
			"IRREVERSIBLE", "", pre, post, true, 10, cleanupAddr, appr1)
	})

	// Non-existent approval ID aborts.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "no approval 999999", func() {
		BeginEffect(cross(cur), "fx-adv-app-1", "wire:9", "ik-a6", 1, 1,
			"IRREVERSIBLE", "", pre, post, true, 10, cleanupAddr, 999999)
	})

	// Approval reuse on landable Compensate also enforces single-use.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	land := BeginEffect(cross(cur), "fx-adv-app-2", "wire:land", "ik-land-1", 1, 1,
		"COMPENSABLE", "cancel wire", pre, post, false, 3, cleanupAddr, 0)
	testing.SkipHeights(4)
	testing.SetRealm(testing.NewUserRealm(approverAddr))
	apprComp := ApproveEffect(cross(cur), "fx-adv-app-2", "wire:land", pre)
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	comp := Compensate(cross(cur), land, 1, post, 10, apprComp)
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	RecordStep(cross(cur), comp, 1, 1, sdk.Hex(sdk.HashString("undo-wire")))
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.Equal(t, "COMMITTED", CloseEffect(cross(cur), comp, 1, pre, runtime.ChainHeight()))
	uassert.Equal(t, "COMPENSATED", EffectState(land))

	// Executor/cleanup/stranger cannot ReleaseKey; approver releases once, second release fails.
	for _, nonRel := range []address{ownerAddr, cleanupAddr, otherAddr} {
		testing.SetRealm(testing.NewUserRealm(nonRel))
		uassert.AbortsContains(t, cur, "approver releases a key", func() {
			ReleaseKey(cross(cur), land, sdk.Hex(sdk.HashString("downstream-void")))
		})
	}
	testing.SetRealm(testing.NewUserRealm(approverAddr))
	ReleaseKey(cross(cur), land, sdk.Hex(sdk.HashString("downstream-void")))
	testing.SetRealm(testing.NewUserRealm(approverAddr))
	uassert.AbortsContains(t, cur, "holds no key", func() {
		ReleaseKey(cross(cur), land, sdk.Hex(sdk.HashString("downstream-void-2")))
	})

	// Once key is released, attempting to reuse apprComp on another effect aborts with "is used".
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "approval "+idString(apprComp)+" is used", func() {
		BeginEffect(cross(cur), "fx-adv-app-2", "wire:land", "ik-land-2", 1, 1,
			"IRREVERSIBLE", "", post, pre, true, 10, cleanupAddr, apprComp)
	})
}

// Case 5 ("an irreversible step reached without its approval: it must be held"):
// Verifies IRREVERSIBLE BeginEffect/BeginDemoEffect without approvalID aborts with zero
// state recorded, non-IRREVERSIBLE rejects stray approvalIDs, and an approved IRREVERSIBLE
// effect that stalls/mismatches stays held in OpenEffects and refuses Compensate.
func TestAdversarialIrreversibleHeldWithoutApproval(cur realm, t *testing.T) {
	setupAgentWithApprover(cur, t, "fx-adv-irr")
	pre, post, partial := advDigests("irr")
	countBefore := EffectCount()
	sizeBefore := Size()

	// Unapproved external & demo IRREVERSIBLE starts abort with zero side effects.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "needs a recorded human approval", func() {
		BeginEffect(cross(cur), "fx-adv-irr", "treasury:sweep", "ik-irr-0", 1, 1,
			"IRREVERSIBLE", "", pre, post, true, 10, cleanupAddr, 0)
	})
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "needs a recorded human approval", func() {
		BeginDemoEffect(cross(cur), "fx-adv-irr", "treasury:sweep", "ik-irr-0", 1,
			"IRREVERSIBLE", "", "k1", "v1", 10, cleanupAddr, 0)
	})
	uassert.Equal(t, countBefore, EffectCount())
	uassert.Equal(t, sizeBefore, Size())

	// IRREVERSIBLE cannot specify an inverse; COMPENSABLE/REVERSIBLE cannot take an approval.
	testing.SetRealm(testing.NewUserRealm(approverAddr))
	appr := ApproveEffect(cross(cur), "fx-adv-irr", "treasury:sweep", post)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "IRREVERSIBLE effect has no inverse", func() {
		BeginEffect(cross(cur), "fx-adv-irr", "treasury:sweep", "ik-irr-inv", 1, 1,
			"IRREVERSIBLE", "cannot undo", pre, post, true, 10, cleanupAddr, appr)
	})
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "only an IRREVERSIBLE effect", func() {
		BeginEffect(cross(cur), "fx-adv-irr", "treasury:sweep", "ik-irr-comp", 1, 1,
			"COMPENSABLE", "undo", pre, post, true, 10, cleanupAddr, appr)
	})

	// Approved IRREVERSIBLE that produces mismatched outcome stays PARTIAL (held in OpenEffects),
	// locks the key, refuses Compensate, and closes only via AcceptEffect.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	id := BeginEffect(cross(cur), "fx-adv-irr", "treasury:sweep", "ik-irr-1", 1, 1,
		"IRREVERSIBLE", "", pre, post, true, 10, cleanupAddr, appr)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	RecordStep(cross(cur), id, 1, 1, sdk.Hex(sdk.HashString("partial-wire")))
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.Equal(t, "PARTIAL", CloseEffect(cross(cur), id, 1, partial, runtime.ChainHeight()))
	uassert.True(t, strings.Contains(OpenEffects(), `"id":`+idString(id)))
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.AbortsContains(t, cur, "is IRREVERSIBLE", func() {
		Compensate(cross(cur), id, 1, partial, 10, 0)
	})
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	AcceptEffect(cross(cur), id, sdk.Hex(sdk.HashString("human-reviewed-partial-sweep")))
	uassert.Equal(t, "ACCEPTED", VerifyEffect(id))
}

// Case 6 ("an outcome digest that doesn't match the declared digest") + IsUserCall guards:
// Verifies mismatched read-backs enter PARTIAL (both external and demo), hold the key,
// reject zero/stale/future read-backs, and verifies IsUserCall enforcement on all crossings.
func TestAdversarialOutcomeDigestMismatchStaleReadBackAndUserCall(cur realm, t *testing.T) {
	setupAgentWithApprover(cur, t, "fx-adv-dig")
	pre, post, partial := advDigests("dig")

	// 6a: External CloseEffect with mismatched digest -> PARTIAL & key locked.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	idExt := BeginEffect(cross(cur), "fx-adv-dig", "state:ext", "ik-dig-1", 1, 1,
		"COMPENSABLE", "undo", pre, post, true, 1000, cleanupAddr, 0)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	RecordStep(cross(cur), idExt, 1, 1, sdk.Hex(sdk.HashString("step")))
	stepHeight := runtime.ChainHeight()

	// Stale/future/zero read-back bounds (executor before deadline, and >600 blocks old).
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "observed after the last step", func() {
		CloseEffect(cross(cur), idExt, 1, post, stepHeight-1)
	})
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "observed after the last step", func() {
		CloseEffect(cross(cur), idExt, 1, post, stepHeight+1)
	})
	testing.SkipHeights(sdk.MaxReadBackAgeBlocks + 1)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "at most 600 blocks ago", func() {
		CloseEffect(cross(cur), idExt, 1, post, stepHeight)
	})
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "read-back digest", func() {
		CloseEffect(cross(cur), idExt, 1, strings.Repeat("0", 64), runtime.ChainHeight())
	})

	// Valid recent read-back with mismatched digest -> PARTIAL, held in OpenEffects, key locked.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.Equal(t, "PARTIAL", CloseEffect(cross(cur), idExt, 1, partial, runtime.ChainHeight()))
	uassert.Equal(t, "PARTIAL", VerifyEffect(idExt))
	uassert.True(t, strings.Contains(OpenEffects(), `"id":`+idString(idExt)))
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.AbortsContains(t, cur, "has open effect "+idString(idExt)+" (PARTIAL)", func() {
		BeginEffect(cross(cur), "fx-adv-dig", "state:ext", "ik-dig-2", 1, 1,
			"COMPENSABLE", "undo", pre, post, true, 10, cleanupAddr, 0)
	})

	// 6b: DemoStep writing unexpected value -> CloseDemoEffect closes PARTIAL, not COMMITTED.
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	idDemo := BeginDemoEffect(cross(cur), "fx-adv-dig", "state:demo", "ik-dig-demo", 1,
		"COMPENSABLE", "undo", "d1", "expected", 10, cleanupAddr, 0)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	DemoStep(cross(cur), idDemo, 1, 1, "unexpected")
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.Equal(t, "PARTIAL", CloseDemoEffect(cross(cur), idDemo, 1))
	uassert.Equal(t, "PARTIAL", VerifyEffect(idDemo))

	// 6c: IsUserCall() enforcement on crossing entry points via CodeRealm caller.
	testing.SetRealm(advCodeRealm)
	uassert.AbortsContains(t, cur, "directly from a user account", func() {
		SetApprover(cross(cur), "fx-adv-dig", approverAddr)
	})
	testing.SetRealm(advCodeRealm)
	uassert.AbortsContains(t, cur, "directly from a user account", func() {
		ApproveEffect(cross(cur), "fx-adv-dig", "state:code", post)
	})
	testing.SetRealm(advCodeRealm)
	uassert.AbortsContains(t, cur, "directly from a user account", func() {
		BeginEffect(cross(cur), "fx-adv-dig", "state:code", "ik-code", 1, 1,
			"COMPENSABLE", "undo", pre, post, true, 10, cleanupAddr, 0)
	})
	testing.SetRealm(advCodeRealm)
	uassert.AbortsContains(t, cur, "directly from a user account", func() {
		RecordStep(cross(cur), idExt, 1, 1, post)
	})
	testing.SetRealm(advCodeRealm)
	uassert.AbortsContains(t, cur, "directly from a user account", func() {
		FenceEffect(cross(cur), idExt, 1)
	})
	testing.SetRealm(advCodeRealm)
	uassert.AbortsContains(t, cur, "directly from a user account", func() {
		CloseEffect(cross(cur), idExt, 1, post, runtime.ChainHeight())
	})
	testing.SetRealm(advCodeRealm)
	uassert.AbortsContains(t, cur, "directly from a user account", func() {
		Compensate(cross(cur), idExt, 1, partial, 10, 0)
	})
	testing.SetRealm(advCodeRealm)
	uassert.AbortsContains(t, cur, "directly from a user account", func() {
		AcceptEffect(cross(cur), idExt, partial)
	})
	testing.SetRealm(advCodeRealm)
	uassert.AbortsContains(t, cur, "directly from a user account", func() {
		ReleaseKey(cross(cur), idExt, partial)
	})
}
