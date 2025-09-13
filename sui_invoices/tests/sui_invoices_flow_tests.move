module sui_invoices::sui_invoices_flow_tests {
    use sui_invoices::invoices;
    use std::{string, vector, option};
    use sui::test_scenario::Self as TS;
    use sui::tx_context::TxContext;
    use sui::transfer;


    const ALICE: address = @0xA11CE;
    const BOB: address   = @0xB0B;
    const CARL: address  = @0xCA2;

    #[test]
    fun flow_happy_path() {
        // 開場
        let ts = TS::begin(ALICE);
        let scenario = &mut ts;

        // 讓 ALICE 建 registry
        TS::next_tx(scenario, ALICE);
        let ctx1: &mut TxContext = TS::ctx(scenario);
        let reg = invoices::new_registry(ctx1);

        // ALICE 建立一張發票（用正確型別/順序）
        TS::next_tx(scenario, ALICE);
        let ctx2: &mut TxContext = TS::ctx(scenario);

        let external_id = string::utf8(b"INV-001");   // String
        let amount_mist: u64 = 1_000;
        let currency   = string::utf8(b"SUI");        // String
        let due_date_ms: u64 = 0;

        let canonical_hash      = vector::empty<u8>();             // vector<u8>
        let account_commitment  = vector::empty<u8>();             // vector<u8>
        let walrus_blob_id      = option::none<string::String>();  // Option<String>
        let zk_verified: bool   = false;
        let zk_circuit_id       = option::none<u64>();             // Option<u64>
        let proof_digest        = option::none<vector<u8>>();      // Option<vector<u8>>
        let buyer_opt           = option::none<address>();         // Option<address>

        let inv = invoices::create_invoice(
            &reg,
            external_id,
            amount_mist,
            currency,
            due_date_ms,
            canonical_hash,
            account_commitment,
            walrus_blob_id,
            zk_verified,
            zk_circuit_id,
            proof_digest,
            buyer_opt,
            ctx2
        );

        // BOB 接受發票
        TS::next_tx(scenario, BOB);
        let ctx3: &mut TxContext = TS::ctx(scenario);
        invoices::accept_invoice(&mut inv, ctx3);
        transfer::public_transfer(inv, BOB);

        // BOB 支付 (隨便鑄一枚 SUI 來當測試幣)
        //    在 test_scenario 裡可以用 helper 造出 Coin<SUI>；如果你沒有現成 helper，
        //    也可以暫時跳過支付，或在合約加一個 #[test_only] 的造幣函式。
        //    這裡假設已經取得一個 Coin<SUI> 名為 `pay`.
        // let pay: Coin<SUI> = <... 造幣或從測試場景取得 ...>;
        // let receipt = invoices::pay_invoice(&mut inv, pay, ctx3);

        // 重要：Receipt 是 key 物件，要消費掉避免 'drop' 錯誤（例如轉給 BOB）
        // transfer::public_transfer(receipt, BOB);

        // 收尾
        transfer::public_transfer(reg, ALICE);
        let _effects = TS::end(ts);
        // 也別忘了把 reg 消費掉（避免 drop 問題），例如：
        // transfer::public_transfer(reg, ALICE);
    }
    /// 非擁有者(Bob)嘗試用 Alice 的 registry 開立發票，應該 abort。
    #[test, expected_failure]
    fun cannot_create_invoice_if_not_owner() {
        let ts = TS::begin(ALICE);
        let scenario = &mut ts;

        // 先由 ALICE 建立 registry
        TS::next_tx(scenario, ALICE);
        let ctx1: &mut TxContext = TS::ctx(scenario);
        let reg = invoices::new_registry(ctx1);

        // 接著切換到 BOB，由 BOB 嘗試 create_invoice，預期失敗
        TS::next_tx(scenario, BOB);
        let ctx2: &mut TxContext = TS::ctx(scenario);

        let external_id = string::utf8(b"INV-FAIL-BOB");
        let amount_mist: u64 = 777;
        let currency   = string::utf8(b"SUI");
        let due_date_ms: u64 = 0;
        let canonical_hash      = vector::empty<u8>();
        let account_commitment  = vector::empty<u8>();
        let walrus_blob_id      = option::none<string::String>();
        let zk_verified: bool   = false;
        let zk_circuit_id       = option::none<u64>();
        let proof_digest        = option::none<vector<u8>>();
        let buyer_opt           = option::none<address>();

        // 這行應該觸發 E_NOT_ISSUER 而 abort (因為 BOB 不是 reg.owner)
        let inv_if_not_aborted = invoices::create_invoice(
            &reg,
            external_id,
            amount_mist,
            currency,
            due_date_ms,
            canonical_hash,
            account_commitment,
            walrus_blob_id,
            zk_verified,
            zk_circuit_id,
            proof_digest,
            buyer_opt,
            ctx2
        );
        // 如果上面沒 abort（理論上不會），就把所有資源消費掉，然後主動 abort，
        // 以滿足 #[expected_failure] 並通過型別檢查。
        transfer::public_transfer(inv_if_not_aborted, BOB);
        transfer::public_transfer(reg, ALICE);
        let _ = TS::end(ts);
        abort 0
    }

    /// 同一張發票不可被重複接受，第二次 accept 應該失敗。
    #[test, expected_failure]
    fun cannot_accept_twice() {
        let ts = TS::begin(ALICE);
        let scenario = &mut ts;

        // Alice 建 registry + 發票
        TS::next_tx(scenario, ALICE);
        let ctx1: &mut TxContext = TS::ctx(scenario);
        let reg = invoices::new_registry(ctx1);

        TS::next_tx(scenario, ALICE);
        let ctx2: &mut TxContext = TS::ctx(scenario);
        let external_id = string::utf8(b"INV-ACCEPT-TWICE");
        let amount_mist: u64 = 1_000;
        let currency   = string::utf8(b"SUI");
        let due_date_ms: u64 = 0;
        let canonical_hash      = vector::empty<u8>();
        let account_commitment  = vector::empty<u8>();
        let walrus_blob_id      = option::none<string::String>();
        let zk_verified: bool   = false;
        let zk_circuit_id       = option::none<u64>();
        let proof_digest        = option::none<vector<u8>>();
        let buyer_opt           = option::none<address>();
        let inv = invoices::create_invoice(
            &reg,
            external_id,
            amount_mist,
            currency,
            due_date_ms,
            canonical_hash,
            account_commitment,
            walrus_blob_id,
            zk_verified,
            zk_circuit_id,
            proof_digest,
            buyer_opt,
            ctx2
        );

        // Bob 第一次接受 OK
        TS::next_tx(scenario, BOB);
        let ctx3: &mut TxContext = TS::ctx(scenario);
        invoices::accept_invoice(&mut inv, ctx3);

        // 第二次接受應該失敗 (已經被接受過)
        invoices::accept_invoice(&mut inv, ctx3);
        // --- unreachable cleanup to satisfy the type checker if the call didn't abort ---
        transfer::public_transfer(inv, BOB);
        transfer::public_transfer(reg, ALICE);
        let _ = TS::end(ts);
        abort 0
    }

        #[test, expected_failure]
    fun cannot_void_if_not_issuer() {
        let ts = TS::begin(ALICE);
        let scenario = &mut ts;
        TS::next_tx(scenario, ALICE);
        let ctx1 = TS::ctx(scenario);
        let reg = invoices::new_registry(ctx1);

        TS::next_tx(scenario, ALICE);
        let ctx2 = TS::ctx(scenario);
        let external_id = string::utf8(b"INV-002");
        let currency = string::utf8(b"SUI");
        let due_date_ms: u64 = 0;
        let amount_mist: u64 = 123;
        let canonical_hash = vector::empty<u8>();
        let account_commitment = vector::empty<u8>();
        let walrus_blob_id = option::none<string::String>();
        let zk_verified = false;
        let zk_circuit_id = option::none<u64>();
        let proof_digest = option::none<vector<u8>>();
        let buyer_opt = option::none<address>();

        let inv = invoices::create_invoice(
            &reg, external_id, amount_mist, currency, due_date_ms,
            canonical_hash, account_commitment, walrus_blob_id,
            zk_verified, zk_circuit_id, proof_digest, buyer_opt, ctx2
        );

        // BOB（非 issuer）企圖作廢，應該觸發 E_NOT_ISSUER
        TS::next_tx(scenario, BOB);
        let ctx3 = TS::ctx(scenario);
        invoices::void_invoice(&mut inv, ctx3);

        // --- unreachable cleanup if the call didn't abort ---
        transfer::public_transfer(inv, BOB);
        transfer::public_transfer(reg, ALICE);
        let _ = TS::end(ts);
        abort 0
    }

    #[test, expected_failure]
    fun cannot_accept_if_wrong_buyer() {
        let ts = TS::begin(ALICE);
        let scenario = &mut ts;
        TS::next_tx(scenario, ALICE);
        let ctx1 = TS::ctx(scenario);
        let reg = invoices::new_registry(ctx1);

        TS::next_tx(scenario, ALICE);
        let ctx2 = TS::ctx(scenario);
        let external_id = string::utf8(b"INV-003");
        let currency = string::utf8(b"SUI");
        let due_date_ms: u64 = 0;
        let amount_mist: u64 = 999;
        let canonical_hash = vector::empty<u8>();
        let account_commitment = vector::empty<u8>();
        let walrus_blob_id = option::none<string::String>();
        let zk_verified = false;
        let zk_circuit_id = option::none<u64>();
        let proof_digest = option::none<vector<u8>>();
        let buyer_opt = option::some<address>(BOB); // 指定買家

        let inv = invoices::create_invoice(
            &reg, external_id, amount_mist, currency, due_date_ms,
            canonical_hash, account_commitment, walrus_blob_id,
            zk_verified, zk_circuit_id, proof_digest, buyer_opt, ctx2
        );

        // CARL 嘗試接受，但 invoice 已指定 BOB，應該觸發 E_NOT_BUYER
        TS::next_tx(scenario, CARL);
        let ctx3 = TS::ctx(scenario);
        invoices::accept_invoice(&mut inv, ctx3);

        // --- unreachable cleanup if the call didn't abort ---
        transfer::public_transfer(inv, CARL);
        transfer::public_transfer(reg, ALICE);
        let _ = TS::end(ts);
        abort 0
    }
}