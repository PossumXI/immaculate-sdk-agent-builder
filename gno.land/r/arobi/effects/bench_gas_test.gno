package effects

import (
	"chain/runtime"
	"testing"

	sdk "gno.land/p/arobi/assurance"
	"gno.land/p/nt/uassert/v0"
)

// Per-step deterministic GnoVM gas benchmarks for the r/arobi/effects lifecycle
// (propose/approve -> begin -> step -> fence/in-doubt -> complete/abort -> compensate -> accept/release).

func TestBenchEffectApproveGas(cur realm, t *testing.T) {
	setupAgentWithApprover(cur, t, "fx-bench-appr")
	_, post, _ := advDigests("bench-appr")
	testing.SetRealm(testing.NewUserRealm(approverAddr))
	appr := ApproveEffect(cross(cur), "fx-bench-appr", "bench:k1", post)
	uassert.True(t, appr > 0)
}

func TestBenchEffectBeginStepCloseCommitGas(cur realm, t *testing.T) {
	setupAgentWithApprover(cur, t, "fx-bench-commit")
	pre, post, _ := advDigests("bench-commit")

	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	id := BeginEffect(cross(cur), "fx-bench-commit", "bench:commit", "ik-bc-1", 1, 1,
		"COMPENSABLE", "undo", pre, post, true, 20, cleanupAddr, 0)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	RecordStep(cross(cur), id, 1, 1, sdk.Hex(sdk.HashString("step-1")))
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	st := CloseEffect(cross(cur), id, 1, post, runtime.ChainHeight())
	uassert.Equal(t, "COMMITTED", st)
}

func TestBenchEffectFenceAbortCompensateGas(cur realm, t *testing.T) {
	setupAgentWithApprover(cur, t, "fx-bench-abort")
	pre, post, partial := advDigests("bench-abort")

	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	id := BeginEffect(cross(cur), "fx-bench-abort", "bench:abort", "ik-ba-1", 1, 1,
		"COMPENSABLE", "undo", pre, post, true, 5, cleanupAddr, 0)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	RecordStep(cross(cur), id, 1, 1, sdk.Hex(sdk.HashString("step-1")))
	testing.SkipHeights(6)

	testing.SetRealm(testing.NewUserRealm(otherAddr))
	uassert.Equal(t, "IN_DOUBT", MarkInDoubt(cross(cur), id))
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	FenceEffect(cross(cur), id, 1)
	testing.SkipHeights(1)

	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	comp := Compensate(cross(cur), id, 1, partial, 10, 0)
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	RecordStep(cross(cur), comp, 1, 1, sdk.Hex(sdk.HashString("undo-1")))
	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	uassert.Equal(t, "COMMITTED", CloseEffect(cross(cur), comp, 1, pre, runtime.ChainHeight()))
	uassert.Equal(t, "COMPENSATED", EffectState(id))
}

func TestBenchEffectAcceptAndReleaseKeyGas(cur realm, t *testing.T) {
	setupAgentWithApprover(cur, t, "fx-bench-rel")
	pre, post, partial := advDigests("bench-rel")

	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	id := BeginEffect(cross(cur), "fx-bench-rel", "bench:rel", "ik-br-1", 1, 1,
		"COMPENSABLE", "undo", pre, post, false, 10, cleanupAddr, 0)
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	RecordStep(cross(cur), id, 1, 1, sdk.Hex(sdk.HashString("step-1")))
	testing.SetRealm(testing.NewUserRealm(ownerAddr))
	uassert.Equal(t, "PARTIAL", CloseEffect(cross(cur), id, 1, partial, runtime.ChainHeight()))

	testing.SetRealm(testing.NewUserRealm(cleanupAddr))
	AcceptEffect(cross(cur), id, sdk.Hex(sdk.HashString("accept-partial")))
	testing.SetRealm(testing.NewUserRealm(approverAddr))
	ReleaseKey(cross(cur), id, sdk.Hex(sdk.HashString("downstream-refused")))
	uassert.Equal(t, "ACCEPTED", EffectState(id))
}
