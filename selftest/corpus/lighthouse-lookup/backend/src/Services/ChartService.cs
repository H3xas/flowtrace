using System.Threading.Tasks;
using Lighthouse.Api.Models;
using Lighthouse.Api.Pipelines;

namespace Lighthouse.Api.Services
{
    public interface IChartService
    {
        Task<ChartResult> Search(ChartQuery query);
    }

    public class ChartService : IChartService
    {
        private readonly RelevancePipeline _pipeline;

        public ChartService(RelevancePipeline pipeline)
        {
            _pipeline = pipeline;
        }

        public async Task<ChartResult> Search(ChartQuery query)
        {
            var context = new ChartContext { Terms = query.Terms, Enhanced = query.Enhanced };
            await Task.CompletedTask;
            return _pipeline.ApplyChartTerms(context, query);
        }
    }
}
