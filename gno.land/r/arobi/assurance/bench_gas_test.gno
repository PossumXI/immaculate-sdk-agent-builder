package assurance

import (
	"strconv"
	"testing"

	sdk "gno.land/p/arobi/assurance"
	"gno.land/p/nt/uassert/v0"
)

// Dedicated AnchorCheckpoint scaling benchmark for the CI gas regression budget.
func TestBenchAnchorCheckpoint20Gas(cur realm, t *testing.T) {
	resetRealm()
	testing.SetRealm(testing.NewUserRealm(deployer))
	sendFee(0)
	SetSettlementSink(cross(cur), opaqueVault)

	testing.SetRealm(testing.NewUserRealm(agentOwner))
	sendFee(0)
	RegisterAgent(cross(cur), "bench-anchor-pro", "Bench Anchor Pro", policyDig1, "")
	testing.SetRealm(testing.NewUserRealm(agentOwner))
	sendFee(agentPlanPriceUgnot)
	SubscribeAgent(cross(cur), "bench-anchor-pro")

	prevRoot := zeroRoot
	for i := uint64(1); i <= 20; i++ {
		testing.SkipHeights(1)
		cpRoot := sdk.Hex(sdk.HashString("anchor-cp-" + strconv.FormatUint(i, 10)))
		testing.SetRealm(testing.NewUserRealm(agentOwner))
		sendFee(anchorFeeUgnot)
		id := AnchorCheckpoint(cross(cur), "bench-anchor-pro", cpRoot, prevRoot, i*2, i, i)
		uassert.Equal(t, i, id)
		prevRoot = cpRoot
	}
	uassert.Equal(t, uint64(20), anchorCount)
}
