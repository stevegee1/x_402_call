// One refresh of the plan inputs from the wearebase gateway, paid from a GBP credits account:
//   1. GET /v1/trading/regional_carbon_intensity/<region>/history?from=<slot start>&to=<+horizon>  (GBP 0.042)
//   2. GET /v1/trading/system_prices/latest                                                         (GBP 0.010)
// A failed price call does not fail the refresh (the plan runs on carbon alone). Refusals (400, 401,
// 402, 404, 503) are never charged by the gateway. Edge-triggered and cyclic: call every PLC cycle;
// a rising bExecute starts a refresh, bExecute low clears bDone / bError. nChargedCalls is valid
// on bDone and on bError (a 200 whose body cannot be read is billed and then fails).
// The forecast is written into the caller's aSlots, so the scheduler can read it without a copy.
//
// The ONLY object in this library that uses Beckhoff libraries:
//   Tc3_IotBase (TF6760 TwinCAT 3 IoT HTTPS/REST): FB_IotHttpClient, FB_IotHttpRequest,
//                                                  FB_IotHttpHeaderFieldMap, ETcIotHttpRequestType
//   Tc3_JsonXml: FB_JsonDomParser, SJsonValue
// Mirrors fetchPlanInputs() in ../../src/feed.ts.
FUNCTION_BLOCK FB_WearebaseFeed
VAR_IN_OUT
    aSlots : ARRAY[0..GVL_Wearebase.MAX_SLOTS - 1] OF ST_CarbonSlot; // out: slot 0 = the half-hour containing nNowUnix
END_VAR
VAR_INPUT
    bExecute      : BOOL;
    sHost         : STRING(255);          // gateway host name, no scheme; applied at first use (changing it needs a runtime restart)
    nPort         : UINT := 443;
    sCaFile       : STRING(255);          // PEM CA bundle on the IPC; enables TLS. Empty = plain HTTP (local gateway only)
    sApiKey       : STRING(80);           // credits key, mk_live_... or mk_test_...
    sRegion       : STRING(40) := 'london'; // one of the 14 NESO regions (see README)
    nHorizonSlots : INT := 48;            // half-hours of forecast, 1..MAX_SLOTS
    nNowUnix      : LINT;                 // UTC seconds: F_FiletimeToUnix(F_GetSystemTime())
    tTimeout      : TIME := T#20S;        // per request, sending and waiting
END_VAR
VAR_OUTPUT
    bBusy          : BOOL;
    bDone          : BOOL;
    bError         : BOOL;
    nHttpStatus    : UINT;
    sError         : STRING(255);
    nSlots         : INT;
    nSlotStartUnix : LINT;
    bPriceValid    : BOOL;
    fPriceGbpMwh   : LREAL;
    nChargedCalls  : UDINT;               // 200 responses this refresh, each billed; valid on bDone and bError
END_VAR
VAR
    fbClient    : FB_IotHttpClient;
    fbRequest   : FB_IotHttpRequest;
    fbHeader    : FB_IotHttpHeaderFieldMap;
    fbJson      : FB_JsonDomParser;
    jsonDoc     : SJsonValue;
    jsonData    : SJsonValue;
    jsonItem    : SJsonValue;
    jsonVal     : SJsonValue;
    rTrig       : R_TRIG;
    tonCarbon   : TON;                    // states 10 and 20: send and wait for the carbon call
    tonPrice    : TON;                    // states 30 and 40: send and wait for the price call
    sConfHost   : STRING(255);
    nConfPort   : UINT;
    nState      : INT;
    sUri        : STRING(255);
    sQuality    : STRING(16);
    sSeries     : STRING(16);
    nIdx        : UDINT;
    nCount      : UDINT;
    nPeriod     : LINT;
    nOffset     : LINT;
    i           : INT;
END_VAR
// @implementation
// The client keeps its connection alive and must run every cycle.
IF NOT fbClient.bConfigured THEN
    fbClient.sHostName := sHost;
    fbClient.nHostPort := nPort;
    sConfHost := sHost;
    nConfPort := nPort;
    fbClient.bKeepAlive := TRUE;
    fbClient.tConnectionTimeout := T#10S;
    IF LEN(sCaFile) > 0 THEN
        fbClient.stTLS.sCA := sCaFile;
    END_IF
END_IF
fbClient.Execute();

rTrig(CLK := bExecute);
IF NOT bExecute THEN
    bBusy := FALSE;
    bDone := FALSE;
    bError := FALSE;
    nState := 0;
ELSIF rTrig.Q THEN
    bBusy := TRUE;
    bDone := FALSE;
    bError := FALSE;
    sError := '';
    nHttpStatus := 0;
    nChargedCalls := 0;
    bPriceValid := FALSE;
    fPriceGbpMwh := 0;
    nSlots := MAX(1, MIN(nHorizonSlots, GVL_Wearebase.MAX_SLOTS));
    nSlotStartUnix := F_SlotStart(nNowUnix);
    FOR i := 0 TO GVL_Wearebase.MAX_SLOTS - 1 DO
        aSlots[i].fGco2 := 0;
        aSlots[i].bValid := FALSE;
    END_FOR
    // Set on every refresh (bAppendValue FALSE replaces the value), so a key written at
    // commissioning or rotated later is used from the next refresh on.
    fbHeader.AddField('Authorization', CONCAT('Bearer ', sApiKey), FALSE);
    fbHeader.AddField('Accept', 'application/json', FALSE);
    sUri := CONCAT('/v1/trading/regional_carbon_intensity/', sRegion);
    sUri := CONCAT(sUri, '/history?from=');
    sUri := CONCAT(sUri, F_UnixToIso(nSlotStartUnix));
    sUri := CONCAT(sUri, '&to=');
    sUri := CONCAT(sUri, F_UnixToIso(nSlotStartUnix + INT_TO_LINT(nSlots) * GVL_Wearebase.SLOT_SECONDS));
    nState := 10;
    IF fbClient.bConfigured AND (sHost <> sConfHost OR nPort <> nConfPort) THEN
        sError := 'host or port changed: restart the TwinCAT runtime to apply';
        nState := 900;
    END_IF
END_IF

tonCarbon(IN := nState = 10 OR nState = 20, PT := tTimeout);
tonPrice(IN := nState = 30 OR nState = 40, PT := tTimeout);

CASE nState OF
10: // carbon request (fbRequest may still be busy with a request abandoned by a timeout)
    IF tonCarbon.Q THEN
        sError := 'carbon request timed out';
        nState := 900;
    ELSIF fbRequest.SendRequest(sUri := sUri, fbClient := fbClient, eRequestType := ETcIotHttpRequestType.HTTP_GET,
                             pContent := 0, nContentSize := 0, fbHeader := fbHeader) THEN
        nState := 20;
    END_IF

20: // carbon response
    IF tonCarbon.Q THEN
        sError := 'carbon request timed out';
        nState := 900;
    ELSIF NOT fbRequest.bBusy THEN
        IF fbRequest.bError THEN
            sError := CONCAT('carbon request failed, error ', TO_STRING(fbRequest.eErrorId));
            nState := 900;
        ELSE
            nHttpStatus := fbRequest.nStatusCode;
            IF nHttpStatus <> 200 THEN
                CASE nHttpStatus OF
                    400: sError := 'bad request (check region and horizon)';
                    401: sError := 'API key rejected';
                    402: sError := 'out of credits: top up the account';
                    404: sError := 'no forecast recorded for this range yet';
                    503: sError := 'data stale or store unavailable: retry later';
                ELSE
                    sError := CONCAT('HTTP ', UINT_TO_STRING(nHttpStatus));
                END_CASE
                nState := 900;
            ELSE
                nChargedCalls := nChargedCalls + 1;
                jsonDoc := fbRequest.GetJsonDomContent(fbJson);
                IF jsonDoc = 0 THEN
                    sError := 'carbon response is not JSON';
                    nState := 900;
                ELSE
                    jsonData := fbJson.FindMember(jsonDoc, 'data');
                    nCount := 0;
                    IF jsonData <> 0 THEN
                        nCount := fbJson.GetArraySize(jsonData);
                    END_IF
                    nIdx := 0;
                    WHILE nIdx < nCount DO
                        jsonItem := fbJson.GetArrayValueByIdx(jsonData, nIdx);
                        nPeriod := -1;
                        sQuality := '';
                        jsonVal := fbJson.FindMember(jsonItem, 'from');
                        IF jsonVal <> 0 THEN
                            nPeriod := F_IsoToUnix(fbJson.GetString(jsonVal));
                        END_IF
                        jsonVal := fbJson.FindMember(jsonItem, 'quality');
                        IF jsonVal <> 0 THEN
                            sQuality := fbJson.GetString(jsonVal);
                        END_IF
                        nOffset := nPeriod - nSlotStartUnix;
                        IF nPeriod >= 0 AND sQuality = 'ok' AND nOffset >= 0
                           AND nOffset MOD GVL_Wearebase.SLOT_SECONDS = 0
                           AND nOffset / GVL_Wearebase.SLOT_SECONDS < INT_TO_LINT(nSlots) THEN
                            jsonVal := fbJson.FindMember(jsonItem, 'value');
                            IF jsonVal <> 0 AND_THEN fbJson.IsNumber(jsonVal) THEN
                                aSlots[LINT_TO_INT(nOffset / GVL_Wearebase.SLOT_SECONDS)].fGco2 := fbJson.GetDouble(jsonVal);
                                aSlots[LINT_TO_INT(nOffset / GVL_Wearebase.SLOT_SECONDS)].bValid := TRUE;
                            END_IF
                        END_IF
                        nIdx := nIdx + 1;
                    END_WHILE
                    nState := 30;
                END_IF
            END_IF
        END_IF
    END_IF

30: // price request
    IF tonPrice.Q THEN
        nState := 100;
    ELSIF fbRequest.SendRequest(sUri := '/v1/trading/system_prices/latest', fbClient := fbClient, eRequestType := ETcIotHttpRequestType.HTTP_GET,
                             pContent := 0, nContentSize := 0, fbHeader := fbHeader) THEN
        nState := 40;
    END_IF

40: // price response: any failure leaves bPriceValid FALSE and still completes the refresh
    IF tonPrice.Q THEN
        nState := 100;
    ELSIF NOT fbRequest.bBusy THEN
        IF NOT fbRequest.bError AND fbRequest.nStatusCode = 200 THEN
            nChargedCalls := nChargedCalls + 1;
            jsonDoc := fbRequest.GetJsonDomContent(fbJson);
            jsonData := 0;
            nCount := 0;
            IF jsonDoc <> 0 THEN
                jsonData := fbJson.FindMember(jsonDoc, 'data');
            END_IF
            IF jsonData <> 0 THEN
                nCount := fbJson.GetArraySize(jsonData);
            END_IF
            nIdx := 0;
            WHILE nIdx < nCount DO
                jsonItem := fbJson.GetArrayValueByIdx(jsonData, nIdx);
                sSeries := '';
                jsonVal := fbJson.FindMember(jsonItem, 'series');
                IF jsonVal <> 0 THEN
                    sSeries := fbJson.GetString(jsonVal);
                END_IF
                IF sSeries = 'ssp' THEN
                    nPeriod := -1;
                    sQuality := '';
                    jsonVal := fbJson.FindMember(jsonItem, 'from');
                    IF jsonVal <> 0 THEN
                        nPeriod := F_IsoToUnix(fbJson.GetString(jsonVal));
                    END_IF
                    jsonVal := fbJson.FindMember(jsonItem, 'quality');
                    IF jsonVal <> 0 THEN
                        sQuality := fbJson.GetString(jsonVal);
                    END_IF
                    jsonVal := fbJson.FindMember(jsonItem, 'value');
                    IF (nPeriod >= 0 AND sQuality = 'ok' AND nPeriod >= nSlotStartUnix - GVL_Wearebase.PRICE_MAX_AGE_SECONDS AND jsonVal <> 0)
                       AND_THEN fbJson.IsNumber(jsonVal) THEN
                        fPriceGbpMwh := fbJson.GetDouble(jsonVal);
                        bPriceValid := TRUE;
                    END_IF
                    nIdx := nCount; // first ssp entry only
                ELSE
                    nIdx := nIdx + 1;
                END_IF
            END_WHILE
        END_IF
        nState := 100;
    END_IF

100: // done; held until bExecute goes low
    bBusy := FALSE;
    bDone := TRUE;

900: // error; held until bExecute goes low
    bBusy := FALSE;
    bError := TRUE;
END_CASE
